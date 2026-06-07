use anchor_lang::prelude::*;

pub const HOUSE_EDGE_BASIS_POINT: u16 = 150;
pub const MIN_BET_LAMPORTS: u64 = 10_000_000;
pub const MIN_ROLL: u8 = 1;
pub const MAX_ROLL: u8 = 99;

#[derive(AnchorSerialize, AnchorDeserialize)]
pub struct DiceOracle {
    pub roll: u8,
    pub nonce: u128,
}

#[account]
#[derive(InitSpace)]
pub struct BetConfig {
    pub player: Pubkey,
    pub seed: u128,
    pub slot: u64,
    pub amount: u64,
    pub roll: u8,
    pub bump: u8,
}

impl BetConfig {
    pub fn to_slice(&self) -> Vec<u8> {
        let mut s = self.player.to_bytes().to_vec();

        s.extend(&self.amount.to_le_bytes());
        s.extend(&self.seed.to_le_bytes());
        s.extend(&self.slot.to_le_bytes());
        s.extend(&[self.roll, self.bump]);
        s
    }
}
