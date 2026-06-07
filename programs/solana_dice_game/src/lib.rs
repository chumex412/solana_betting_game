use anchor_lang::prelude::*;

declare_id!("3RZ3bqgGFdNATvEprY3uNX7iGYwxeMHuPQ2qaYHpMsB7");

pub mod instructions;
pub mod state;

pub use instructions::*;
pub use state::*;

#[program]
pub mod solana_dice_game {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        msg!("Greetings from: {:?}", ctx.program_id);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize {}
