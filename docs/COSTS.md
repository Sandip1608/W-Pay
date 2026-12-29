# What it costs

[← README](../README.md)

`npm run compare:cost` reads the network's base reserve from Horizon and compares the three ways of telling
customers apart. For 10,000 customers who each pay once (mainnet reserve of 0.5 XLM, fees measured 29 Dec 2026):

| | Locked in reserves | Spent on fees | Keys to guard |
| --- | --- | --- | --- |
| Shared address + memo | 0 | 0 | 1 |
| One account per customer | 10,000 XLM (15,000 with a USDC trustline) | 0.2 XLM | 10,000 |
| **W-Pay** | **0** | **1,984 XLM** | **1** (plus the watchtower's) |

There is also a fixed cost that does not depend on the number of customers: keeping the contract itself
alive. Extending the treasury's code and instance to 90 days cost **31.5 XLM** in one transaction on testnet
for today's contract ([`55837952…31350922`](https://stellar.expert/explorer/testnet/tx/55837952498fafa87bff2813e68472a545c7ad80e53eee3ca440f09b31350922)), up from 16.9 XLM for the smaller contract of 26 Dec
([`4a82ee86…b5118dd4`](https://stellar.expert/explorer/testnet/tx/4a82ee86fafbd3256e36e494ec4fa5c6c5c13db6e3905e4fa49d82e7b5118dd4); 12.9 XLM for the smaller contract before collect and the watchtower were added), and another extension falls due roughly every 60 days; what a repeat costs has
not been measured. For a merchant with few payments this, not the per-invoice fee, is the main cost. Mainnet
pricing may differ and has not been measured either.

W-Pay's cost is not zero, and it is spent rather than locked. An address is free to create and costs nothing
if it is never paid. When it is paid, the operator pays the network for the treasury contract's own record of
the deposit, which is what lets the contract enforce payouts and refunds. Fees charged on testnet for this
contract:

| Transaction | Fee | Example |
| --- | --- | --- |
| The watchtower's note of a deposit | 0.0602469 XLM | [`6386f7f8…dc153dd4`](https://stellar.expert/explorer/testnet/tx/6386f7f8a5c0c9452e5c5abd760294f7c27978bad9481c24b395b7d1dc153dd4) |
| Record the first deposit to an address | 0.1372021 XLM | [`7a2f51c2…bd12888d`](https://stellar.expert/explorer/testnet/tx/7a2f51c26910ff5ad7e3db35f912ace70d9f7d5dc6f3fc5bbf4a5ee0bd12888d) |
| Record each later deposit to the same address | 0.0263137 XLM | [`1a212b06…d830ee1e`](https://stellar.expert/explorer/testnet/tx/1a212b06a1e868eb2724c6d115150c4c194db8df2b39a64f51daf918d830ee1e) |
| Pay out | 0.0009957 XLM | [`c1ec6f65…c2f2c14c`](https://stellar.expert/explorer/testnet/tx/c1ec6f6540a4cac18f31b28e6cc5f180036b9e0c09dd92748cfbfdf2c2f2c14c) |

These were measured on 29 December 2026, after the contract moved to soroban-sdk 30 and began to require a
watchtower's note for every deposit. On 26 December, before both, recording a first deposit cost 0.0879349 XLM
and a later one 0.0171623 XLM, with no note. A paid invoice therefore went from about 0.09 XLM to about 0.20 XLM:
the note is a new transaction, and the record itself also became dearer after the move to soroban-sdk 30, for
a reason that has not been looked into. Nothing has been done yet to make either cheaper.

So W-Pay ties up far less money for invoices and for customers who deposit now and then. For an address that
takes many deposits the fees add up: past about 11 deposits per customer (17 with USDC) an account's locked
reserve is the smaller number. Mainnet fees can differ from testnet's. The contract keeps three records alive for 90 days
after a first deposit; whether a shorter period would cut the fee has not been measured.
