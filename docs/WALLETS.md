# Which wallets can pay a `W...` address

[← README](../README.md)

W-Pay's invoice addresses are CAP-84 muxed contract addresses (`W...`), new in Stellar Protocol 30
(testnet 3 Nov 2026, mainnet 23 Nov 2026, per [Stellar's software versions page](https://developers.stellar.org/docs/networks/software-versions)).
A wallet has to know the format to send to one. This page says what is known, what was tested here, and how
W-Pay gets paid by wallets that cannot.

A customer can pay an invoice in two ways, and a wallet can support one without the other:

- **(a) Send screen:** the customer pastes or scans the `W...` address in their wallet's own Send screen.
  The wallet has to accept the format.
- **(b) "Pay with your wallet" button:** the checkout builds the token transfer to the `W...` address
  itself, and the wallet only shows and signs it. The customer picks the wallet in
  [Stellar Wallets Kit](https://github.com/Creit-Tech/Stellar-Wallets-Kit)'s chooser, which offers
  fourteen. The wallet does not need to parse a `W...` address in a Send field; it needs to sign a Soroban
  contract call.

## What is known

Status as of 29 December 2026. "Tested here" means a payment on testnet whose transaction you can look up.

| Wallet | (a) Send screen | (b) W-Pay's button | Source |
| --- | --- | --- | --- |
| Varial (Freighter) extension | Yes, per its release notes | **Tested here**: [`b7ebcfec…`](https://stellar.expert/explorer/testnet/tx/b7ebcfecde04c082996704fa22ea17a83facb04d061b4e1f00d56e75b918e607), [`c19ae04e…`](https://stellar.expert/explorer/testnet/tx/c19ae04e2d652a66e725d8f2d3e64de4e472f5c5d302356d219198636eff4658) (Brave, 29 Dec); and through the wallet chooser, Varial 5.55.0 recorded on video: [`2edd710e…`](https://stellar.expert/explorer/testnet/tx/2edd710eda1c0e6a1ed859237e7b3a0ab387305887616b12ffea0b2c9c876e24), an Orbit Market order [`d159bc65…`](https://stellar.expert/explorer/testnet/tx/d159bc65a44d90ff9633446cef9f398352c2887791a951919004fe15bc0849b6). Declining in the wallet leaves the invoice unpaid | [Release 5.52.0](https://github.com/stellar/freighter/releases): "Send to muxed contract (W) addresses", stellar-sdk 17.4.0 for Protocol 30 |
| Varial (Freighter) mobile | Yes, per its release notes | Not applicable (no browser API) | [Release 1.29.30](https://github.com/stellar/freighter-mobile/releases): "Send to muxed contract (W) addresses" |
| xBull | No evidence | Offered by the button, not yet tested here | [Releases](https://github.com/Creit-Tech/xBull-Wallet/releases): latest notes mention Protocol 23, nothing on Protocol 30 |
| Albedo, LOBSTR (extension), Hana, Rabet | Unknown | Offered by the button, not yet tested here | No public statement found |
| MetaMask (Stellar snap), Bitget Wallet, OneKey, Klever, D'CENT, Scopuly | Unknown | Offered by the button, not yet tested here | No public statement found |
| Fordefi, Cactus Link (institutional custody) | Not applicable | Offered by the button, not yet tested here | For a platform or merchant paying from a custody account |
| LOBSTR mobile, Solar, Beans, Ledger, Trezor | Unknown | Not offered (LOBSTR mobile needs WalletConnect; hardware wallets need their transports) | No public statement found |
| Exchanges (Coinbase, Kraken, Binance) | Unknown; Kraken's Stellar withdrawals are reported to take `G...` and `M...` only | Not applicable | No public statement found |

"Unknown" means nobody has said, not that it fails. The way to settle it is to try:

## Test a wallet yourself

Open **[`/wallets`](https://w-pay.onrender.com/wallets)** on the hosted demo, pick your wallet, and send
0.1 testnet XLM to the address it gives you. If the payment arrives, the page records it with its
transaction, and the table above can say "tested here". If the wallet refuses the address, one click
records that too. The live results are on the same page and at `GET /api/public/wallet-checks`.

## How W-Pay covers wallets that cannot send to `W...` yet

- **The button (b)** works whatever a wallet's Send screen accepts, because W-Pay builds the transfer and
  the wallet only signs it. The chooser is Stellar Wallets Kit 2.8, bundled with fourteen wallets (241 KB)
  by `npm run build:wallets` and served from W-Pay's own address. WalletConnect (LOBSTR mobile; 2 MB and a
  Reown project id), HOT (300 KB), Ledger and Trezor are left out. Adding one is a line in
  `scripts/build-wallets.ts`. Whatever wallet signs, the server relays
  only one transfer of the invoice's asset to the invoice's address.
- **Customer deposit addresses** are the same `W...` format, so an exchange that cannot withdraw to one
  cannot use them yet. For that case the honest answer today is: not supported, and this page will say when
  that changes.
- **Developers:** `@stellar/stellar-sdk` 17.3.0 and later encode, decode and validate `W...` addresses
  (`StrKey.isValidMuxedContract`, `encodeMuxedContractAddress`) and `addSacTransferOperation` accepts a
  `W...` destination ([release notes](https://github.com/stellar/js-stellar-sdk/releases)). Version 16.4
  can read the format but its `Address` helpers throw on it.
