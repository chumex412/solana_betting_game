use anchor_lang::{
    prelude::*,
    system_program::{transfer, Transfer},
};

use crate::{error::Error, BetConfig};

#[derive(Accounts)]
pub struct RefundBet<'info> {
    #[account(mut)]
    pub player: Signer<'info>,
    /// CHECK: This is safe
    pub house: UncheckedAccount<'info>,
    #[account(
        mut,
        seeds = [b"vault", house.key().as_ref()],
        bump
    )]
    pub vault: SystemAccount<'info>,
    #[account(
        mut,
        has_one = player,
        close = player,
        seeds = [b"bet", vault.key().as_ref(), player.key().as_ref(), bet.seed.to_le_bytes().as_ref()],
        bump,
    )]
    pub bet: Account<'info, BetConfig>,
    pub system_program: Program<'info, System>,
}

impl<'info> RefundBet<'info> {
    pub fn handler(&mut self, bumps: RefundBetBumps) -> Result<()> {
        let slot = Clock::get()?.slot;
        let elapsed_slots = slot.checked_sub(self.bet.slot).ok_or(Error::MathOverflow)?;

        require!(elapsed_slots > 1000, Error::TimeoutNotReached);

        let accounts = Transfer {
            from: self.vault.to_account_info(),
            to: self.player.to_account_info(),
        };

        let house = &self.house;

        let house_key = house.key();
        let seed = &[b"vault".as_ref(), house_key.as_ref(), &[bumps.vault]];
        let signer_seeds = &[seed.as_slice()];

        let ctx = CpiContext::new_with_signer(
            self.system_program.to_account_info(),
            accounts,
            signer_seeds,
        );

        transfer(ctx, self.bet.amount)
    }
}
