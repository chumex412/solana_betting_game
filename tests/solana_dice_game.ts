import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import NodeWallet from "@coral-xyz/anchor/dist/cjs/nodewallet";
import {
  Commitment,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
} from "@solana/web3.js";
import { BN } from "bn.js";
import { expect } from "chai";
import { randomBytes } from "crypto";

import { SolanaDiceGame } from "../target/types/solana_dice_game";

const commitment: Commitment = "confirmed";
const ROLL = 50; // player wins when oracle roll < 50
const BET_AMOUNT = BigInt(LAMPORTS_PER_SOL / 100); // 0.01 SOL
const HOUSE_FUND = new BN(500_000_000); // 0.5 SOL
const seed = new BN(randomBytes(16));

// Compute the bet PDA off-chain given the vault, player, and seed.
function deriveBetPda(
  vault: PublicKey,
  player: PublicKey,
  seed: anchor.BN,
  programId: PublicKey,
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [
      Buffer.from("bet"),
      vault.toBuffer(),
      player.toBuffer(),
      seed.toBuffer("le", 16),
    ],
    programId,
  );
  return pda;
}

function errorMessage(e: any): string {
  if (Array.isArray(e.logs)) return e.logs.join("\n");
  return e.message ?? String(e);
}

describe("solana_dice_game", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.SolanaDiceGame as Program<SolanaDiceGame>;

  const confirmTxn = async (signature: string) => {
    const latestBlockHash = await provider.connection.getLatestBlockhash();
    await provider.connection.confirmTransaction(
      { signature, ...latestBlockHash },
      commitment,
    );
  };

  const house = provider.wallet as NodeWallet;
  const player = Keypair.generate();

  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), house.publicKey.toBuffer()],
    program.programId,
  );

  const winBetPda = deriveBetPda(
    vault,
    player.publicKey,
    seed,
    program.programId,
  );

  // Shared between "rejects oracle with wrong nonce" and "rejects when no oracle instruction".
  let nonceSeed: anchor.BN;
  let nonceBet: PublicKey;

  before(async () => {
    const txn = await provider.connection.requestAirdrop(
      player.publicKey,
      2 * LAMPORTS_PER_SOL,
    );
    await confirmTxn(txn);
  });

  // ─── initialize ───────────────────────────────────────────────────────────

  it("Initialize: house funds the vault", async () => {
    const vaultBefore = await provider.connection.getBalance(vault);

    const tx = await program.methods
      .initialize(HOUSE_FUND)
      .accountsStrict({
        house: house.publicKey,
        vault,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    await confirmTxn(tx);

    const vaultAfter = await provider.connection.getBalance(vault);
    expect(vaultAfter - vaultBefore).to.eq(HOUSE_FUND.toNumber());
  });

  // ─── place_bet ────────────────────────────────────────────────────────────

  it("Place bet: player creates bet account and deposits SOL", async () => {
    const playerBefore = await provider.connection.getBalance(player.publicKey);

    const tx = await program.methods
      .placeBet(seed, ROLL, new BN(BET_AMOUNT.toString()))
      .accountsStrict({
        player: player.publicKey,
        house: house.publicKey,
        vault,
        bet: winBetPda,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
    await confirmTxn(tx);

    const bet = await program.account.betConfig.fetch(winBetPda);
    expect(bet.roll).to.eq(ROLL);
    expect(bet.amount.toNumber()).to.eq(Number(BET_AMOUNT));
    expect(bet.player.toBase58()).to.eq(player.publicKey.toBase58());

    const playerAfter = await provider.connection.getBalance(player.publicKey);
    expect(playerAfter).to.be.lessThan(playerBefore);
  });

  // ─── resolve_bet ──────────────────────────────────────────────────────────

  it("Resolve bet: player wins when oracle roll < bet roll", async () => {
    const winningRoll = ROLL - 1; // 49 < 50 → player wins

    const resolveIx = await program.methods
      .resolveBet()
      .accountsStrict({
        house: house.publicKey,
        player: player.publicKey,
        vault,
        bet: winBetPda,
        instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    const playerBefore = await provider.connection.getBalance(player.publicKey);

    // oracle_result nonce must match bet.seed (which equals `seed`)
    const oracleIx = await program.methods
      .oracleResult(winningRoll, seed)
      .instruction();

    const latestBlockHash = await provider.connection.getLatestBlockhash();
    const tx = new Transaction().add(oracleIx, resolveIx);
    tx.feePayer = house.payer.publicKey;
    tx.recentBlockhash = latestBlockHash.blockhash;
    tx.sign(house.payer);
    const sig = await provider.connection.sendRawTransaction(tx.serialize());
    await confirmTxn(sig);

    const playerAfter = await provider.connection.getBalance(player.publicKey);
    // payout = amount * (10000 - 150) / 10000; player also reclaims bet account rent
    const expectedPayout = Math.floor(
      (Number(BET_AMOUNT) * (10000 - 150)) / 10000,
    );
    expect(playerAfter - playerBefore).to.be.greaterThanOrEqual(expectedPayout);

    const betInfo = await provider.connection.getAccountInfo(winBetPda);
    expect(betInfo).to.be.null;
  });

  it("Resolve bet: player loses when oracle roll >= bet roll", async () => {
    const lossSeed = new BN(randomBytes(16));
    const lossBet = deriveBetPda(
      vault,
      player.publicKey,
      lossSeed,
      program.programId,
    );

    const vaultBefore = await provider.connection.getBalance(vault);

    const placeTx = await program.methods
      .placeBet(
        new BN(lossSeed.toString()),
        ROLL,
        new BN(BET_AMOUNT.toString()),
      )
      .accountsStrict({
        player: player.publicKey,
        house: house.publicKey,
        vault,
        bet: lossBet,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
    await confirmTxn(placeTx);

    const losingRoll = ROLL; // 50 >= 50 → player loses

    const resolveIx = await program.methods
      .resolveBet()
      .accountsStrict({
        house: house.publicKey,
        player: player.publicKey,
        vault,
        bet: lossBet,
        instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    const oracleIx = await program.methods
      .oracleResult(losingRoll, lossSeed)
      .instruction();

    const latestBlockHash = await provider.connection.getLatestBlockhash();
    const tx = new Transaction().add(oracleIx, resolveIx);
    tx.feePayer = house.payer.publicKey;
    tx.recentBlockhash = latestBlockHash.blockhash;
    tx.sign(house.payer);
    const sig = await provider.connection.sendRawTransaction(tx.serialize());
    await confirmTxn(sig);

    const vaultAfter = await provider.connection.getBalance(vault);
    expect(vaultAfter).to.be.greaterThan(vaultBefore);

    const betInfo = await provider.connection.getAccountInfo(lossBet);
    expect(betInfo).to.be.null;
  });

  it("Resolve bet: rejects oracle with wrong nonce", async () => {
    nonceSeed = new BN(randomBytes(16));
    nonceBet = deriveBetPda(vault, player.publicKey, nonceSeed, program.programId);

    const placeTx = await program.methods
      .placeBet(nonceSeed, ROLL, new BN(BET_AMOUNT.toString()))
      .accountsStrict({
        player: player.publicKey,
        house: house.publicKey,
        vault,
        bet: nonceBet,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
    await confirmTxn(placeTx);

    const resolveIx = await program.methods
      .resolveBet()
      .accountsStrict({
        house: house.publicKey,
        player: player.publicKey,
        vault,
        bet: nonceBet,
        instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    try {
      // nonce 999 does not match nonceSeed → InvalidOracleData
      const oracleIx = await program.methods
        .oracleResult(1, new BN("999"))
        .instruction();

      const latestBlockHash = await provider.connection.getLatestBlockhash();
      const tx = new Transaction().add(oracleIx, resolveIx);
      tx.feePayer = house.payer.publicKey;
      tx.recentBlockhash = latestBlockHash.blockhash;
      tx.sign(house.payer);
      const sig = await provider.connection.sendRawTransaction(tx.serialize());
      await confirmTxn(sig);
      expect.fail("should have thrown InvalidOracleData");
    } catch (e: any) {
      expect(errorMessage(e)).to.include("InvalidOracleData");
    }
  });

  it("Resolve bet: rejects when no oracle instruction precedes resolve_bet", async () => {
    // nonceBet from previous test is still open — resolve failed, account persists.
    const resolveIx = await program.methods
      .resolveBet()
      .accountsStrict({
        house: house.publicKey,
        player: player.publicKey,
        vault,
        bet: nonceBet,
        instructionSysvar: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram: SystemProgram.programId,
      })
      .instruction();

    // Send ONLY resolve_bet — no preceding oracle instruction.
    // current_idx == 0, so require!(current_idx > 0) fires MissingOracleInstruction.
    try {
      const latestBlockHash = await provider.connection.getLatestBlockhash();
      const tx = new Transaction().add(resolveIx);
      tx.feePayer = house.payer.publicKey;
      tx.recentBlockhash = latestBlockHash.blockhash;
      tx.sign(house.payer);
      const sig = await provider.connection.sendRawTransaction(tx.serialize());
      await confirmTxn(sig);
      expect.fail("should have thrown MissingOracleInstruction");
    } catch (e: any) {
      expect(errorMessage(e)).to.include("MissingOracleInstruction");
    }
  });

  // ─── refund_bet ───────────────────────────────────────────────────────────

  it("Refund bet: reverts if the 1000-slot timeout has not elapsed", async () => {
    const refundSeed = new BN(randomBytes(16));
    const refundBet = deriveBetPda(
      vault,
      player.publicKey,
      refundSeed,
      program.programId,
    );

    const placeTx = await program.methods
      .placeBet(refundSeed, ROLL, new BN(BET_AMOUNT.toString()))
      .accountsStrict({
        player: player.publicKey,
        house: house.publicKey,
        vault,
        bet: refundBet,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
    await confirmTxn(placeTx);

    try {
      const tx = await program.methods
        .refundBet()
        .accountsStrict({
          player: player.publicKey,
          house: house.publicKey,
          vault,
          bet: refundBet,
          systemProgram: SystemProgram.programId,
        })
        .signers([player])
        .rpc();
      await confirmTxn(tx);
      expect.fail("should have thrown TimeoutNotReached");
    } catch (e: any) {
      expect(errorMessage(e)).to.include("TimeoutNotReached");
    }
  });
});
