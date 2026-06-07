use anchor_lang::prelude::*;

#[error_code]

pub enum Error {
    #[msg("Math overflowed")]
    MathOverflow,
    #[msg("The expected timeout has not been acheived")]
    TimeoutNotReached,
    #[msg("Oracle instruction missing from transaction")]
    MissingOracleInstruction,
    #[msg("Oracle data is invalid or nonce mismatch")]
    InvalidOracleData,
}
