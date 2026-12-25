//! Minimal W-Pay treasury: holds every invoice deposit under one C... address and lets a
//! single admin move funds out. Deposits need no contract code at all (the token credits the
//! base address); this exists so the pooled balance is actually spendable.
#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, token, Address, BytesN, Env, Vec};

#[contracttype]
enum DataKey {
    Admin,
}

#[contract]
pub struct Treasury;

#[contractimpl]
impl Treasury {
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Pooled balance of `token` held by this treasury.
    pub fn balance(env: Env, token: Address) -> i128 {
        token::Client::new(&env, &token).balance(&env.current_contract_address())
    }

    /// Admin-only transfer of `amount` of `token` to `to` (single payout or refund).
    pub fn withdraw(env: Env, token: Address, to: Address, amount: i128) {
        Self::admin(env.clone()).require_auth();
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }

    /// Admin-only split payout: every `(recipient, amount)` is paid in this one transaction,
    /// or none is. Used to pay a merchant, a platform fee and other parties atomically.
    pub fn payout(env: Env, token: Address, payments: Vec<(Address, i128)>) {
        Self::admin(env.clone()).require_auth();
        let client = token::Client::new(&env, &token);
        let from = env.current_contract_address();
        for (to, amount) in payments.iter() {
            client.transfer(&from, &to, &amount);
        }
    }

    /// Admin-only code upgrade, so the treasury address never has to change again.
    pub fn upgrade(env: Env, wasm_hash: BytesN<32>) {
        Self::admin(env.clone()).require_auth();
        // Kept as deployed: switching to the newer name would change the on-chain wasm hash.
        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(wasm_hash);
    }
}

#[cfg(test)]
mod test;
