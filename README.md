# Solana Dice Game

An on-chain dice betting game built with [Anchor](https://www.anchor-lang.com/) on Solana. Players bet SOL against a house vault on the outcome of a dice roll. The result is committed by the house in the same transaction as the resolution, using the instruction-sysvar oracle pattern to prevent manipulation.

## How it works

```
  House             Player
    │                 │
    │  initialize()   │
    │────────────────>│
    │  funds vault    │
    │                 │
    │                 │  place_bet(seed, roll, amount)
    │<────────────────│
    │                 │  creates BetConfig PDA, deposits SOL to vault
    │                 │
    │  resolve_bet()  │
    │  (+ oracle ix)  │
    │────────────────>│
    │                 │  reads oracle from same tx, pays out if player won
```

### Oracle mechanism

Dice resolution uses Solana's `Instructions` sysvar to read a "commit" instruction placed immediately before `resolve_bet` in the same transaction. The house builds a transaction like:

```
ix[0]: bare instruction carrying DiceOracle { roll: u8, nonce: u128 }
ix[1]: resolve_bet  ← reads ix[0] via sysvar
```

`nonce` must equal `bet.seed` — a value chosen by the player at bet time — so the house cannot swap the oracle for a different bet.

### Payout

If `oracle.roll < bet.roll`, the player wins:

```
payout = bet_amount × (10_000 − 150) / 10_000
```

The house keeps 150 basis points (1.5%) as an edge. If the player loses, the vault keeps the full bet amount.

### Refund path

If the house never resolves a bet, the player can call `refund_bet` after **1 000 slots** have passed to recover their deposit.

---

## Program accounts

| Account | Type            | Seeds                                   | Description                  |
| ------- | --------------- | --------------------------------------- | ---------------------------- |
| `vault` | `SystemAccount` | `["vault", house]`                      | House-controlled SOL reserve |
| `bet`   | `BetConfig`     | `["bet", vault, player, seed_le_bytes]` | Per-bet state PDA            |

### `BetConfig` fields

| Field    | Type     | Description                                        |
| -------- | -------- | -------------------------------------------------- |
| `player` | `Pubkey` | Player who placed the bet                          |
| `seed`   | `u128`   | Nonce chosen by the player; must match oracle      |
| `slot`   | `u64`    | Slot the bet was placed (refund timeout reference) |
| `amount` | `u64`    | Lamports deposited                                 |
| `roll`   | `u8`     | Target roll (1–99); player wins when `dice < roll` |
| `bump`   | `u8`     | PDA canonical bump                                 |

---

## Instructions

### `initialize(amount: u64)`

House funds the vault with `amount` lamports.

| Account | Role                    |
| ------- | ----------------------- |
| `house` | Signer, payer           |
| `vault` | PDA — receives lamports |

### `place_bet(seed: u128, roll: u8, amount: u64)`

Player picks a roll target and deposits `amount` lamports into the vault.

- `roll` must be in [1, 99].
- `seed` is a nonce that ties the bet to a specific oracle commit.
- A `BetConfig` PDA is created and rent is paid by the player.

| Account  | Role                            |
| -------- | ------------------------------- |
| `player` | Signer, payer                   |
| `house`  | Identifies which vault to use   |
| `vault`  | PDA — receives bet deposit      |
| `bet`    | PDA — created, stores bet state |

### `resolve_bet()`

House resolves the bet. Must be called as **instruction index ≥ 1** in a transaction where the previous instruction carries a serialised `DiceOracle`.

| Account              | Role                            |
| -------------------- | ------------------------------- |
| `house`              | Signer                          |
| `player`             | Receives payout or rent reclaim |
| `vault`              | PDA — source of payout          |
| `bet`                | PDA — read then closed          |
| `instruction_sysvar` | Auto-resolved                   |

Errors: `MissingOracleInstruction`, `InvalidOracleData`

### `refund_bet()`

Player reclaims deposit after the house fails to resolve within 1 000 slots.

| Account  | Role                            |
| -------- | ------------------------------- |
| `player` | Signer, receives refund         |
| `house`  | Identifies which vault to drain |
| `vault`  | PDA — source of refund          |
| `bet`    | PDA — read then closed          |

Error: `TimeoutNotReached`

---

## Error codes

| Code | Name                       | Description                                              |
| ---- | -------------------------- | -------------------------------------------------------- |
| 6000 | `MathOverflow`             | Arithmetic overflow in payout calculation                |
| 6001 | `TimeoutNotReached`        | Refund called before 1 000 slots have elapsed            |
| 6002 | `MissingOracleInstruction` | No oracle instruction precedes `resolve_bet`             |
| 6003 | `InvalidOracleData`        | Oracle data is malformed or nonce doesn't match bet seed |

---

## Constants

| Constant                 | Value        | Description                    |
| ------------------------ | ------------ | ------------------------------ |
| `HOUSE_EDGE_BASIS_POINT` | `150`        | 1.5% house cut on winning bets |
| `MIN_BET_LAMPORTS`       | `10_000_000` | 0.01 SOL minimum bet           |
| `MIN_ROLL`               | `1`          | Lowest valid roll target       |
| `MAX_ROLL`               | `99`         | Highest valid roll target      |

---

## Getting started

### Prerequisites

- [Rust](https://www.rust-lang.org/tools/install) + `solana` toolchain
- [Anchor CLI](https://www.anchor-lang.com/docs/installation) `0.31.x`
- Node.js ≥ 18 and `yarn`
- A local validator (`solana-test-validator`) or `anchor localnet`

### Build

```bash
anchor build
```

### Test

```bash
anchor test
```

The test suite covers:

| Test                        | What it checks                                                      |
| --------------------------- | ------------------------------------------------------------------- |
| `initialize`                | Vault receives exact HOUSE_FUND lamports                            |
| `place_bet`                 | BetConfig PDA created with correct fields; player balance decreases |
| `resolve_bet: win`          | Player receives payout ≥ expected; bet account closed               |
| `resolve_bet: loss`         | Vault balance increases; bet account closed                         |
| `resolve_bet: wrong nonce`  | `InvalidOracleData` error returned                                  |
| `resolve_bet: no oracle ix` | `MissingOracleInstruction` error returned                           |
| `refund_bet: too early`     | `TimeoutNotReached` error returned                                  |

### Deploy (localnet)

```bash
solana-test-validator &
anchor deploy
```

Program ID: `3RZ3bqgGFdNATvEprY3uNX7iGYwxeMHuPQ2qaYHpMsB7`

---

## Project structure

```
programs/solana_dice_game/src/
├── lib.rs                   # Program entry points
├── state.rs                 # BetConfig account + DiceOracle struct
├── error.rs                 # Custom error codes
└── instructions/
    ├── initialize.rs
    ├── place_bet.rs
    ├── resolve_bet.rs
    └── refund_bet.rs
tests/
└── solana_dice_game.ts      # Integration tests (Mocha + Chai)
```

## Screenshot

![Screenshot of the result of anchor test](https://res.cloudinary.com/da8vqkdmt/image/upload/v1780921255/Screen_Shot_2026-06-08_at_1.16.16_PM_cr820k.png)
