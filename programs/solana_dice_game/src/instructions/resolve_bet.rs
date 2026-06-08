use anchor_lang::{
    prelude::*,
    solana_program::sysvar::{
        instructions::{load_current_index_checked, load_instruction_at_checked, ID as INSTRUCTIONS_ID},
    },
    system_program::{transfer, Transfer},
};

use crate::{error::Error, BetConfig, DiceOracle, HOUSE_EDGE_BASIS_POINT};

#[derive(Accounts)]
pub struct ResolveBet<'info> {
    #[account(mut)]
    pub house: Signer<'info>,
    /// CHECK: player receiving funds
    #[account(mut)]
    pub player: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"vault", house.key().as_ref()],
        bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        close = player,
        seeds = [b"bet", vault.key().as_ref(), player.key().as_ref(), bet.seed.to_le_bytes().as_ref()],
        bump = bet.bump,
    )]
    pub bet: Account<'info, BetConfig>,
    /// CHECK: sysvar
    #[account(address = INSTRUCTIONS_ID)]
    pub instruction_sysvar: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

impl<'info> ResolveBet<'info> {
    pub fn handler(&mut self, bumps: ResolveBetBumps) -> Result<()> {
        let current_idx = load_current_index_checked(&self.instruction_sysvar)? as usize;

        require!(current_idx > 0, Error::MissingOracleInstruction);
        let oracle_ix = load_instruction_at_checked(current_idx - 1, &self.instruction_sysvar)
            .map_err(|_| Error::MissingOracleInstruction)?;

        // Skip the 8-byte Anchor instruction discriminator
        let oracle = DiceOracle::try_from_slice(
            oracle_ix.data.get(8..).ok_or(Error::InvalidOracleData)?,
        )
        .map_err(|_| Error::InvalidOracleData)?;

        require!(oracle.nonce == self.bet.seed, Error::InvalidOracleData);

        let dice_roll = oracle.roll;

        if dice_roll < self.bet.roll {
            let payout_amount = self
                .bet
                .amount
                .checked_mul(10000 - HOUSE_EDGE_BASIS_POINT as u64)
                .ok_or(Error::MathOverflow)?
                .checked_div(10000)
                .ok_or(Error::MathOverflow)?;

            let house_key = self.house.key();

            let seeds = &[b"vault", house_key.as_ref(), &[bumps.vault]];
            let signer_seeds = &[seeds.as_slice()];

            let accounts = Transfer {
                from: self.vault.to_account_info(),
                to: self.player.to_account_info(),
            };

            let ctx = CpiContext::new_with_signer(
                self.system_program.to_account_info(),
                accounts,
                signer_seeds,
            );

            transfer(ctx, payout_amount)?;
        }

        Ok(())
    }
}
