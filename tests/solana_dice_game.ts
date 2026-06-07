import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { SolanaDiceGame } from "../target/types/solana_dice_game";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { assert } from "chai";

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

// Build and send [oracleIx, resolveIx] in one transaction, then confirm.
// The program reads the oracle from instruction index (current - 1) via sysvar.
async function sendOracleAndResolve(
  connection: Connection,
  oracleData: Buffer,
  resolveIx: TransactionInstruction,
  feePayer: Keypair
): Promise<string> {
  const oracleIx = new TransactionInstruction({
    programId: SystemProgram.programId,
    keys: [],
    data: oracleData,
  });
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const tx = new Transaction().add(oracleIx, resolveIx);
  tx.feePayer = feePayer.publicKey;
  tx.recentBlockhash = blockhash;
  tx.sign(feePayer);
  const sig = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight });
  return sig;
}

// Extract a searchable error string from either a SendTransactionError (logs)
// or an AnchorError (.message) so the same assert works across both call styles.
function errorMessage(e: any): string {
  if (Array.isArray(e.logs)) return e.logs.join("\n");
  return e.message ?? String(e);
}

describe("solana_dice_game", () => {
  anchor.setProvider(anchor.AnchorProvider.env());
  const provider = anchor.getProvider() as anchor.AnchorProvider;
  const program = anchor.workspace.SolanaDiceGame as Program<SolanaDiceGame>;
  const connection = provider.connection;

  const house = (provider.wallet as anchor.Wallet).payer;
  const player = Keypair.generate();

  // vault PDA — needed for off-chain bet-PDA derivation; Anchor auto-resolves it on-chain.
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("vault"), house.publicKey.toBuffer()],
    program.programId
  );

  const BET_SEED = BigInt("123456789");
  const ROLL = 50; // player wins when dice roll < 50
  const BET_AMOUNT = new BN(10_000_000); // 0.01 SOL
  const HOUSE_FUND = new BN(500_000_000); // 0.5 SOL

  // Pre-compute the win-scenario bet PDA.
  const winBetPda = deriveBetPda(vault, player.publicKey, BET_SEED, program.programId);

  before(async () => {
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const sig = await connection.requestAirdrop(player.publicKey, 2_000_000_000);
    await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight });
  });

  // ─── initialize ───────────────────────────────────────────────────────────

  it("initialize: house funds the vault", async () => {
    const vaultBefore = await connection.getBalance(vault);

    await program.methods
      .initialize(HOUSE_FUND)
      .accounts({ house: house.publicKey })
      .signers([house])
      .rpc();

    const vaultAfter = await connection.getBalance(vault);
    assert.equal(
      vaultAfter - vaultBefore,
      HOUSE_FUND.toNumber(),
      "vault should receive exactly HOUSE_FUND lamports"
    );
  });

  // ─── place_bet ────────────────────────────────────────────────────────────

  it("place_bet: player creates a bet account and deposits SOL", async () => {
    const playerBefore = await connection.getBalance(player.publicKey);

    await program.methods
      .placeBet(new BN(BET_SEED.toString()), ROLL, BET_AMOUNT)
      .accounts({ player: player.publicKey, house: house.publicKey })
      .signers([player])
      .rpc();

    const bet = await program.account.betConfig.fetch(winBetPda);
    assert.equal(bet.roll, ROLL, "roll should match");
    assert.equal(bet.amount.toNumber(), BET_AMOUNT.toNumber(), "amount should match");
    assert.equal(bet.player.toBase58(), player.publicKey.toBase58(), "player should match");

    const playerAfter = await connection.getBalance(player.publicKey);
    assert.isBelow(playerAfter, playerBefore, "player should have spent SOL for bet + rent");
  });

  // ─── resolve_bet ──────────────────────────────────────────────────────────

  it("resolve_bet: player wins when oracle roll < bet roll", async () => {
    const winningRoll = ROLL - 1; // 49 < 50 → player wins
    const oracleData = serializeDiceOracle(winningRoll, BET_SEED);

    const resolveIx = await program.methods
      .resolveBet()
      .accountsPartial({ house: house.publicKey, player: player.publicKey, bet: winBetPda })
      .instruction();

    const playerBefore = await connection.getBalance(player.publicKey);
    await sendOracleAndResolve(connection, oracleData, resolveIx, house);
    const playerAfter = await connection.getBalance(player.publicKey);

    // payout = amount * (10000 - 150) / 10000  (house edge = 150 bps)
    const expectedPayout = Math.floor((BET_AMOUNT.toNumber() * (10000 - 150)) / 10000);
    // player also reclaims rent from the closed bet account, so net gain ≥ payout
    assert.isAtLeast(
      playerAfter - playerBefore,
      expectedPayout,
      "player should receive at least the payout amount"
    );

    const betInfo = await connection.getAccountInfo(winBetPda);
    assert.isNull(betInfo, "bet account should be closed after resolve");
  });

  it("resolve_bet: player loses when oracle roll >= bet roll (vault keeps bet)", async () => {
    const lossSeed = BigInt("987654321");
    const lossBet = deriveBetPda(vault, player.publicKey, lossSeed, program.programId);

    await program.methods
      .placeBet(new BN(lossSeed.toString()), ROLL, BET_AMOUNT)
      .accounts({ player: player.publicKey, house: house.publicKey })
      .signers([player])
      .rpc();

    const losingRoll = ROLL; // 50 >= 50 → player loses
    const oracleData = serializeDiceOracle(losingRoll, lossSeed);

    const resolveIx = await program.methods
      .resolveBet()
      .accountsPartial({ house: house.publicKey, player: player.publicKey, bet: lossBet })
      .instruction();

    const vaultBefore = await connection.getBalance(vault);
    await sendOracleAndResolve(connection, oracleData, resolveIx, house);
    const vaultAfter = await connection.getBalance(vault);

    assert.isAbove(vaultAfter, vaultBefore, "vault should retain the losing bet");

    const betInfo = await connection.getAccountInfo(lossBet);
    assert.isNull(betInfo, "bet account should be closed after resolve");
  });

  it("resolve_bet: rejects oracle with wrong nonce", async () => {
    const nonceSeed = BigInt("111222333");
    const nonceBet = deriveBetPda(vault, player.publicKey, nonceSeed, program.programId);

    await program.methods
      .placeBet(new BN(nonceSeed.toString()), ROLL, BET_AMOUNT)
      .accounts({ player: player.publicKey, house: house.publicKey })
      .signers([player])
      .rpc();

    // oracle nonce (999) does NOT match bet.seed (111222333) → InvalidOracleData
    const oracleData = serializeDiceOracle(1, BigInt("999"));

    const resolveIx = await program.methods
      .resolveBet()
      .accountsPartial({ house: house.publicKey, player: player.publicKey, bet: nonceBet })
      .instruction();

    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
      const oracleIx = new TransactionInstruction({
        programId: SystemProgram.programId,
        keys: [],
        data: oracleData,
      });
      const tx = new Transaction().add(oracleIx, resolveIx);
      tx.feePayer = house.publicKey;
      tx.recentBlockhash = blockhash;
      tx.sign(house);
      const sig = await connection.sendRawTransaction(tx.serialize());
      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight });
      assert.fail("should have thrown InvalidOracleData");
    } catch (e: any) {
      assert.include(errorMessage(e), "InvalidOracleData");
    }
  });

  it("resolve_bet: rejects when no oracle instruction precedes resolve_bet", async () => {
    // The nonce bet from the previous test is still open — resolve failed, account persists.
    const nonceSeed = BigInt("111222333");
    const nonceBet = deriveBetPda(vault, player.publicKey, nonceSeed, program.programId);

    const resolveIx = await program.methods
      .resolveBet()
      .accountsPartial({ house: house.publicKey, player: player.publicKey, bet: nonceBet })
      .instruction();

    // Send ONLY resolve_bet — no preceding oracle instruction.
    // current_idx == 0, so require!(current_idx > 0) fires MissingOracleInstruction.
    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
      const tx = new Transaction().add(resolveIx);
      tx.feePayer = house.publicKey;
      tx.recentBlockhash = blockhash;
      tx.sign(house);
      const sig = await connection.sendRawTransaction(tx.serialize());
      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight });
      assert.fail("should have thrown MissingOracleInstruction");
    } catch (e: any) {
      assert.include(errorMessage(e), "MissingOracleInstruction");
    }
  });

  // ─── refund_bet ───────────────────────────────────────────────────────────

  it("refund_bet: reverts if the 1000-slot timeout has not elapsed", async () => {
    const refundSeed = BigInt("444555666");
    const refundBet = deriveBetPda(vault, player.publicKey, refundSeed, program.programId);

    await program.methods
      .placeBet(new BN(refundSeed.toString()), ROLL, BET_AMOUNT)
      .accounts({ player: player.publicKey, house: house.publicKey })
      .signers([player])
      .rpc();

    try {
      await program.methods
        .refundBet()
        .accountsPartial({ house: house.publicKey, bet: refundBet })
        .signers([player])
        .rpc();
      assert.fail("should have thrown TimeoutNotReached");
    } catch (e: any) {
      assert.include(errorMessage(e), "TimeoutNotReached");
    }
  });
});
