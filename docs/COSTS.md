# What it costs

[← README](../README.md)

`npm run compare:cost` reads the network's base reserve from Horizon and compares the three ways of telling
customers apart. For 10,000 customers who each pay once (mainnet reserve of 0.5 XLM, 26 Dec 2026):

| | Locked in reserves | Spent on fees | Keys to guard |
| --- | --- | --- | --- |
| Shared address + memo | 0 | 0 | 1 |
| One account per customer | 10,000 XLM (15,000 with a USDC trustline) | 0.2 XLM | 10,000 |
| **W-Pay** | **0** | **889 XLM** | **1** |

There is also a fixed cost that does not depend on the number of customers: keeping the contract itself
alive. Extending the treasury's code and instance to 90 days cost **16.9 XLM** in one transaction on testnet
([`4a82ee86…b5118dd4`](https://stellar.expert/explorer/testnet/tx/4a82ee86fafbd3256e36e494ec4fa5c6c5c13db6e3905e4fa49d82e7b5118dd4); 12.9 XLM for the smaller contract before collect and the watchtower were added), and another extension falls due roughly every 60 days; what a repeat costs has
not been measured. For a merchant with few payments this, not the per-invoice fee, is the main cost. Mainnet
pricing may differ and has not been measured either.

W-Pay's cost is not zero, and it is spent rather than locked. An address is free to create and costs nothing
if it is never paid. When it is paid, the operator pays the network for the treasury contract's own record of
the deposit, which is what lets the contract enforce payouts and refunds. Fees charged on testnet for this
contract:

| Transaction | Fee | Example |
| --- | --- | --- |
| Record the first deposit to an address | 0.0879349 XLM | [`346fc985…017a79c2`](https://stellar.expert/explorer/testnet/tx/346fc9859bc72bca741da19ab28d588fbacc7b15a2210e00016dc158017a79c2) |
| Record each later deposit to the same address | 0.0171623 XLM | [`74ad69cc…c6a26e60`](https://stellar.expert/explorer/testnet/tx/74ad69cce7d2cf09a0229aafa3774204550a1ebcc1d0117ff6ef7a8ec6a26e60) |
| Pay out | 0.0009882 XLM | [`d428c9e5…453501b7`](https://stellar.expert/explorer/testnet/tx/d428c9e5fe384cf9e86316ffd3937fb4da6eb7f39a809ec3703edcd6453501b7) |

So W-Pay ties up far less money for invoices and for customers who deposit now and then. For an address that
takes many deposits the fees add up: past about 55 deposits per customer (84 with USDC) an account's locked
reserve is the smaller number. Mainnet fees can differ from testnet's. The contract keeps three records alive for 90 days
after a first deposit; whether a shorter period would cut the fee has not been measured.
