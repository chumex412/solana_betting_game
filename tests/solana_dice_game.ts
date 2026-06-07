import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import NodeWallet from "@coral-xyz/anchor/dist/cjs/nodewallet";
import { SolanaDiceGame } from "../target/types/solana_dice_game";
import {
  Commitment,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { BN } from "bn.js";
import { expect } from "chai";

const commitment: Commitment = "confirmed";

// Encode a u128 as a 16-byte little-endian Buffer (matches Rust u128::to_le_bytes).
function seedToBuffer(n: bigint): Buffer {
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(n & BigInt("0xffffffffffffffff"), 0);
  b.writeBigUInt64LE(n >> BigInt(64), 8);
  return b;
}

// Serialize a DiceOracle { roll: u8, nonce: u128 } in Borsh layout.
function serializeDiceOracle(roll: number, nonce: bigint): Buffer {
  const buf = Buffer.alloc(17);
  buf.writeUInt8(roll, 0);
  buf.writeBigUInt64LE(nonce & BigInt("0xffffffffffffffff"), 1);
  buf.writeBigUInt64LE(nonce >> BigInt(64), 9);
  return buf;
}

// Compute the bet PDA off-chain given the vault, player, and seed.
function deriveBetPda(
  vault: PublicKey,
  player: PublicKey,
  seed: bigint,
  programId: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("bet"), vault.toBuffer(), player.toBuffer(), seedToBuffer(seed)],
    programId
  );
  return pda;
}

// Extract a searchable error string from either a SendTransactionError (logs)
// or an AnchorError (.message).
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
      commitment
    );
  };

  const house = provider.wallet as NodeWallet;
  const player = Keypair.generate();

  // vault PDA — needed for off-chain bet-PDA derivation; passed in accountsStrict.
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), house.publicKey.toBuffer()],
    program.programId
  );

  const BET_SEED = BigInt("123456789");
  const ROLL = 50; // player wins when oracle roll < 50
  const BET_AMOUNT = new BN(10_000_000); // 0.01 SOL
  const HOUSE_FUND = new BN(500_000_000); // 0.5 SOL

  const winBetPda = deriveBetPda(vault, player.publicKey, BET_SEED, program.programId);

  before(async () => {
    const txn = await provider.connection.requestAirdrop(
      player.publicKey,
      2 * LAMPORTS_PER_SOL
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
      .placeBet(new BN(BET_SEED.toString()), ROLL, BET_AMOUNT)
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
    expect(bet.amount.toNumber()).to.eq(BET_AMOUNT.toNumber());
    expect(bet.player.toBase58()).to.eq(player.publicKey.toBase58());

    const playerAfter = await provider.connection.getBalance(player.publicKey);
    expect(playerAfter).to.be.lessThan(playerBefore);
  });

  // ─── resolve_bet ──────────────────────────────────────────────────────────

  it("Resolve bet: player wins when oracle roll < bet roll", async () => {
    const winningRoll = ROLL - 1; // 49 < 50 → player wins
    const oracleData = serializeDiceOracle(winningRoll, BET_SEED);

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

    const latestBlockHash = await provider.connection.getLatestBlockhash();
    const oracleIx = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [],
      data: oracleData,
    });
    const tx = new Transaction().add(oracleIx, resolveIx);
    tx.feePayer = house.payer.publicKey;
    tx.recentBlockhash = latestBlockHash.blockhash;
    tx.sign(house.payer);
    const sig = await provider.connection.sendRawTransaction(tx.serialize());
    await confirmTxn(sig);

    const playerAfter = await provider.connection.getBalance(player.publicKey);
    // payout = amount * (10000 - 150) / 10000; player also reclaims bet account rent
    const expectedPayout = Math.floor((BET_AMOUNT.toNumber() * (10000 - 150)) / 10000);
    expect(playerAfter - playerBefore).to.be.greaterThanOrEqual(expectedPayout);

    const betInfo = await provider.connection.getAccountInfo(winBetPda);
    expect(betInfo).to.be.null;
  });

  it("Resolve bet: player loses when oracle roll >= bet roll", async () => {
    const lossSeed = BigInt("987654321");
    const lossBet = deriveBetPda(vault, player.publicKey, lossSeed, program.programId);

    const placeTx = await program.methods
      .placeBet(new BN(lossSeed.toString()), ROLL, BET_AMOUNT)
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
    const oracleData = serializeDiceOracle(losingRoll, lossSeed);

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

    const vaultBefore = await provider.connection.getBalance(vault);

    const latestBlockHash = await provider.connection.getLatestBlockhash();
    const oracleIx = new TransactionInstruction({
      programId: SystemProgram.programId,
      keys: [],
      data: oracleData,
    });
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
    const nonceSeed = BigInt("111222333");
    const nonceBet = deriveBetPda(vault, player.publicKey, nonceSeed, program.programId);

    const placeTx = await program.methods
      .placeBet(new BN(nonceSeed.toString()), ROLL, BET_AMOUNT)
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

    // oracle nonce (999) does NOT match bet.seed (111222333) → InvalidOracleData
    const oracleData = serializeDiceOracle(1, BigInt("999"));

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
      const latestBlockHash = await provider.connection.getLatestBlockhash();
      const oracleIx = new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [],
        data: oracleData,
      });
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
    const nonceSeed = BigInt("111222333");
    const nonceBet = deriveBetPda(vault, player.publicKey, nonceSeed, program.programId);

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
    const refundSeed = BigInt("444555666");
    const refundBet = deriveBetPda(vault, player.publicKey, refundSeed, program.programId);

    const placeTx = await program.methods
      .placeBet(new BN(refundSeed.toString()), ROLL, BET_AMOUNT)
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
