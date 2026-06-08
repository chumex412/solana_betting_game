use anchor_lang::prelude::*;

declare_id!("FYHjJwFRmJmYRFFq1374taGAjHNSaUBQFyV1gb7yM3BP");

pub mod error;
pub mod instructions;
pub mod state;

pub use error::*;
pub use instructions::*;
pub use state::*;

#[program]
pub mod solana_dice_game {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, amount: u64) -> Result<()> {
        ctx.accounts.init(amount)
    }

    pub fn oracle_result(_ctx: Context<OracleResult>, _roll: u8, _nonce: u128) -> Result<()> {
        Ok(())
    }

    pub fn place_bet(ctx: Context<PlaceBet>, seed: u128, roll: u8, amount: u64) -> Result<()> {
        ctx.accounts.create_bet(ctx.bumps, seed, roll, amount)?;
        ctx.accounts.deposit(amount)
    }

    pub fn refund_bet(ctx: Context<RefundBet>) -> Result<()> {
        ctx.accounts.handler(ctx.bumps)
    }

    pub fn resolve_bet(ctx: Context<ResolveBet>) -> Result<()> {
        ctx.accounts.handler(ctx.bumps)
    }
}
