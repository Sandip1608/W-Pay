# Evidence on testnet

[← README](../README.md)

Every row is a real transaction on Stellar testnet. `npm run verify:evidence` looks each one up on public sources, with no key, and prints what it did.

| What | Value |
| --- | --- |
| Treasury contract | [`CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3`](https://stellar.expert/explorer/testnet/contract/CDQH3DSN3YN63Z3FHVN4ATV37IJHG3DIAI6Q2XW4TQS75NQXFIXJMPL3) |
| Treasury wasm hash | `2ea3e485cec3c286a3f2b16e2afa498dc61602eb5f351b13319a96f17822ea2a` (upgraded in place on 30 Dec so that the post-quantum guardian must co-sign every rule change and noted deposits count as owed: upload [`78876605…9c6e57f8`](https://stellar.expert/explorer/testnet/tx/78876605d93c6182c3c001c938a023ecb38173c5833c648215f851ff9c6e57f8), upgrade [`744fff6b…006159f6`](https://stellar.expert/explorer/testnet/tx/744fff6b78965c059d42001fdfd55049ccea8a4fbba04f89eb620364006159f6). Before that `44610a98…cf664c71`, upgraded in place on 29 Dec to require the watchtower's note and bind ids to terms: upload [`675dd28d…cef4c0cf`](https://stellar.expert/explorer/testnet/tx/675dd28d780e20fadfde7b82e85a72925f5cb8bd06465f7a8a2debd9cef4c0cf), upgrade [`53201e7e…a7bab5f6`](https://stellar.expert/explorer/testnet/tx/53201e7ea68f269f13a60f04f14e10692cf3f2993b17dfd1bf8027bfa7bab5f6). Before that `1d5aab35…e2e39853`, upgraded in place on 29 Dec to add the guardian: upload [`e83e7d2f…3745eed7`](https://stellar.expert/explorer/testnet/tx/e83e7d2fb28ac0db37b37cc3306511fdaf07439ba05749ee7e8839b33745eed7), upgrade [`708e6a56…9e9b8bb8`](https://stellar.expert/explorer/testnet/tx/708e6a565b7ba94377d734b7642f9420ee4012469aa62f53c1946b349e9b8bb8); a payment and a payout on the new code: [`e97f95b9…8e9010f0`](https://stellar.expert/explorer/testnet/tx/e97f95b94bce80ad5a301cd053e7d9827406eb87061133c42c6b2b1a8e9010f0) / [`04479226…a0794213`](https://stellar.expert/explorer/testnet/tx/0447922682b1b3071844069a185c905b64b3abdcad142821e91c31e2a0794213). Before that `ec2d86f5…23549347`, upgraded in place on 26 Dec to add collect, reclaim and the watchtower: upload [`4ad7a74b…b9266bee`](https://stellar.expert/explorer/testnet/tx/4ad7a74b91d21b0b61fb80fb6ac0941295adf2e3641e036b4604d5aab9266bee), upgrade [`6376ead3…838d60b7`](https://stellar.expert/explorer/testnet/tx/6376ead3306f4dbd0db0830b591050912b6f2a0903505f5559e0e756838d60b7); before that `77218f07…4c21e919`, `e40734d5…e37841a2`) |
| Deployer / admin / demo payer | `GC23QT6ZFYZB7I57VLKTAOGQABQS7KVKT54QVTXTTZWNKU2DURDVROQB` |
| Assets | XLM `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, USDC (Circle testnet) `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` |
| Wasm upload / contract deploy | [`c4de13c0…8241e6b3`](https://stellar.expert/explorer/testnet/tx/c4de13c0f40de1bafaffa88d66a33231a41d4928c27d92d94296502c8241e6b3) / [`635f71af…f05dd591`](https://stellar.expert/explorer/testnet/tx/635f71af5d94c8a5a2b2ed98057eaa0315bac57ff6d921deb90d839ef05dd591) |
| Invoice payment to a `W...` address → `PAID` | [`e2d6b571…31be4596`](https://stellar.expert/explorer/testnet/tx/e2d6b57125643833f8176d4e824e354494ba2e04a7a1eb955189a30a31be4596) |
| Payout of that invoice to the merchant | [`6e2eb016…4f49f66f`](https://stellar.expert/explorer/testnet/tx/6e2eb01611886652689d03d87100434c82db56be9c141974e212f84d4f49f66f) |
| Overpayment: 0.4 XLM excess refunded to the payer | [`64b57ba9…489163cf`](https://stellar.expert/explorer/testnet/tx/64b57ba9712fa677c908ed30c83c97301e95de1fa487c26f05895e76489163cf) |
| Late payment to an expired invoice, refunded | [`17ba0dc0…f2f426cb`](https://stellar.expert/explorer/testnet/tx/17ba0dc01186bb1cffea78a9e98a1efeabe7c737af00c0575580cf67f2f426cb) |
| USDC sent to an XLM invoice, refunded in USDC | [`94856195…9693df58`](https://stellar.expert/explorer/testnet/tx/94856195cf82b72545adf0237a74376af77f7e1673ea50fa736cbb879693df58) |
| One payout to three parties: merchant 1.75, seller 0.2, platform 0.05 XLM | [`2530aefc…8fc92fa9`](https://stellar.expert/explorer/testnet/tx/2530aefc312be432a190619bc1647fa2d8584877f34b5bfdf24fd5758fc92fa9) |
| Invoice priced at 0.25 USD (2.0675169 XLM at the live rate), paid by a wallet-signed transaction relayed by the server | [`2aed3de5…386351ff`](https://stellar.expert/explorer/testnet/tx/2aed3de5d5d303acbb71017c59c412c3911100ce2d655d80265c2070386351ff) |
| **Freighter**, 29 Dec: "Pay with your wallet" clicked on the hosted checkout in Brave, with the Freighter extension. Freighter showed and signed each transfer to the invoice's `W...` address and the server relayed it: a 1 XLM invoice paid, then a 0.5 XLM invoice paid after a first attempt was rejected in the wallet (which left it unpaid) | [`b7ebcfec…b918e607`](https://stellar.expert/explorer/testnet/tx/b7ebcfecde04c082996704fa22ea17a83facb04d061b4e1f00d56e75b918e607) / [`c19ae04e…6eff4658`](https://stellar.expert/explorer/testnet/tx/c19ae04e2d652a66e725d8f2d3e64de4e472f5c5d302356d219198636eff4658) |
| Customer deposit address: two USDC deposits (0.3 + 0.45) swept to the merchant in one payout | [`427d09d5…4b39b506`](https://stellar.expert/explorer/testnet/tx/427d09d56ebf3ab11245bf2ce4edf665e005ff8a88d5a2fc4f48ff984b39b506) |
| Prepaid tab: the single 0.32 XLM top-up that paid for six requests | [`27f93026…8fadeb00`](https://stellar.expert/explorer/testnet/tx/27f9302635bd22c1ee5857451132e7151e97ba831176888cd1c219978fadeb00) |
| Prepaid tab closed: the unspent 0.02 XLM returned to the funder | [`3c3169b4…5dccfc48`](https://stellar.expert/explorer/testnet/tx/3c3169b474f001d47e9324629c87b5eacfa7890aaa549d43fcb0f8fd5dccfc48) |
| Prepaid tab closed: the 0.30 XLM that was spent, paid out to the service | [`13acee10…3c27b662`](https://stellar.expert/explorer/testnet/tx/13acee106cf0f8d7a7a5311d9c511f31d0bb02bbec1a426b75fc546e3c27b662) |
| 0.1 XLM sent to the closed tab, refunded automatically | [`ea4e124f…0a81541b`](https://stellar.expert/explorer/testnet/tx/ea4e124ffd265af960486414a10aa7a2182c0a875d72127076ed71a60a81541b) |
| Pay-per-request: an agent's 0.05 XLM payment that unlocked a 200 | [`28474837…325848dc`](https://stellar.expert/explorer/testnet/tx/284748379b9e01f4ec030859a787ab30e770a1a5c3d8083de4fcfd2b325848dc) |
| **Enforced contract:** one `settle` paying the three recipients recorded for the invoice (merchant 87.5 %, platform 2.5 %, seller 10 %) | [`083b20f5…e370e981`](https://stellar.expert/explorer/testnet/tx/083b20f5f0781e32ae385180c468ce9c760d2e1310cc7268e874c76ee370e981) |
| Enforced contract: merchant-requested refund of 0.5 XLM, sent by the contract to the payer | [`973c13b6…d180b365`](https://stellar.expert/explorer/testnet/tx/973c13b6fdee202c69866103d9c4cb3f5b11a2cab1ee0182af7d3d8fd180b365) |
| Enforced contract: the rest of that invoice (1.0 XLM) paid out | [`3c296bb3…6cf09a8d`](https://stellar.expert/explorer/testnet/tx/3c296bb366b02f8d68c8146c9a8a40399cc6d62b64c7d6e80baa0b596cf09a8d) |
| Enforced contract: USDC deposit address, two deposits (0.4 + 0.25) credited and swept in one payout | [`55b0f256…7d9ede91`](https://stellar.expert/explorer/testnet/tx/55b0f25603310bb1be08d11e3e1da7803430a8c91180a71b7b1aa1807d9ede91) |
| Payment to an address of no invoice, returned without ever being credited | [`317a2276…7cc90bc9`](https://stellar.expert/explorer/testnet/tx/317a2276607e1d8d591366e87960730ee6b1e5fb931007d014ba14bc7cc90bc9) |
| **x402:** the official x402 client pays 0.01 USDC and gets its 200 in the same request | [`27cd20dc…d28763da`](https://stellar.expert/explorer/testnet/tx/27cd20dc259c98af8ace4e1b1e649f4de4cde8b8bec24dcbc33228cfd28763da) |
| SDK: invoice paid, 0.4 XLM refunded on request, 1.1 XLM paid out | [`558c6e6b…5bd240d9`](https://stellar.expert/explorer/testnet/tx/558c6e6bf48c30252393a53185dd448e4790606dace5a66073a73cf05bd240d9) / [`48e93875…1bf617e5`](https://stellar.expert/explorer/testnet/tx/48e938755422ebdb408e154fb93310ff79fbfd6cf6c06328d28a8c6a1bf617e5) / [`08004f94…d817702a`](https://stellar.expert/explorer/testnet/tx/08004f943ca2539a6414a2183912b4b2b2ba08ab69bed157d549e1f0d817702a) |
| **Subscription** (0.2 XLM per period): first payment, `PENDING` → `ACTIVE` | [`9003cfd4…a2437a9d`](https://stellar.expert/explorer/testnet/tx/9003cfd4b1744aa0f8cd8270fd8c7d1bd79e3ab2cec7d5b7ad6c2a76a2437a9d) |
| Subscription: left to lapse, then 0.3 XLM sent: `LAPSED` → `ACTIVE`, 0.1 XLM carried towards the next period | [`453b6667…1a97f835`](https://stellar.expert/explorer/testnet/tx/453b66674e6fe8607eb1c16acb26b3e310321de31f86a85908d66ead1a97f835) |
| Subscription: the 0.5 XLM received, paid out to the merchant | [`ed3b8e21…a29efe93`](https://stellar.expert/explorer/testnet/tx/ed3b8e216fc9a2949bf63dcb3ec01d7554f08d1ea604196c8f7eaafaa29efe93) |
| **Derived address:** computed offline by the SDK, then registered and paid: `PAID` | [`17539008…0a445e9b`](https://stellar.expert/explorer/testnet/tx/175390088a5d03e51ef501087432d9aac97fc3e5bd1c64c19d62a1bf0a445e9b) |
| Derived address paid **before** it was registered (0.25 XLM, held), then registered for 0.2 XLM: credited as `OVERPAID` | [`587880a1…89cc7387`](https://stellar.expert/explorer/testnet/tx/587880a15df1590dc553d0215f923a94f2d7201fa7198651735160d189cc7387) |
| …and the 0.05 XLM above the price refunded | [`04581261…20ab33b6`](https://stellar.expert/explorer/testnet/tx/04581261c6a50bfa0ab2a832873681da8a18ddaaa67b121d589464ff20ab33b6) |
| A second unregistered address paid 0.15 XLM and never registered: returned when the one-minute hold ended | [`d533e9be…4dfaffda`](https://stellar.expert/explorer/testnet/tx/d533e9bec3451acd16534d5cc08aec450fdc4ce96145c4099c72a93a4dfaffda) / [`11a4c6e8…e3dbe00d`](https://stellar.expert/explorer/testnet/tx/11a4c6e8068a01346c9c7551f520977c0a90b1b561990143c589e091e3dbe00d) |
| **The lab** (`/lab`), 27 Dec: a treasury of its own, [`CDBHBQ4S…47SBRBOP`](https://stellar.expert/explorer/testnet/contract/CDBHBQ4S34WTD3LXRX3PF3TL6BJOND6AWT2CCGFKLL6Q673C47SBRBOP), running the live treasury's code. Deployed, a 10 XLM invoice paid 12 XLM, recorded by the operator, whose key was then discarded | [`8ef7de2c…93339504`](https://stellar.expert/explorer/testnet/tx/8ef7de2ca6fbe6d8804a948053e5b6898a839638e57dc5c8a032d9cc93339504) / [`e088c9bb…91f3de59`](https://stellar.expert/explorer/testnet/tx/e088c9bb02e8299ec5d466bed3242ad494b96fea33ca3c8ca78547b391f3de59) / [`aecc3e33…2f37902a`](https://stellar.expert/explorer/testnet/tx/aecc3e33081fa0437df72ed4b1690ccee231a1adaaabf9fc10070ef52f37902a) |
| The lab, five minutes later, from the browser: the merchant collected 10 XLM and the payer took back 2 XLM, each signing alone | [`b2f34b9a…567eafdc`](https://stellar.expert/explorer/testnet/tx/b2f34b9ac42ee50e1f2bd6bc44d6fe5880d67c06bedd5be7acc3b3a6567eafdc) / [`81ff3b3a…071e6bc4`](https://stellar.expert/explorer/testnet/tx/81ff3b3ac890f9b303e8b0b03ccc73e3d378db254c0c11c5a128fe11071e6bc4) |
| **Operator gone**, on a separate treasury [`CDOQOP6U…XDHCZ`](https://stellar.expert/explorer/testnet/contract/CDOQOP6UKS5UPVL6Y4MJNQLSQVSIXKJQRMF2VTG2HO5GU3F5YXBXDHCZ) set to 5 minutes of silence, server stopped. A prepaid tab of 0.5 XLM with 0.2 spent: the merchant collected the 0.2 with its own key | [`23c6d3e2…edff3f61`](https://stellar.expert/explorer/testnet/tx/23c6d3e27497fe654f8e04da63fdbe68259bd01eeec51fea79c8e722edff3f61) |
| The tab's funder took back the unspent 0.3, signing alone | [`14ee9a78…2d83f684`](https://stellar.expert/explorer/testnet/tx/14ee9a783f6e82abc2b1a3998631b2f15491a264e1471a5068f9b31b2d83f684) |
| A paid 0.3 XLM invoice: the payer's reclaim was refused by the contract, the merchant collected it | [`3b5940b3…576ce6ed`](https://stellar.expert/explorer/testnet/tx/3b5940b364908409f189d0d1e6d2e82d9f094e40c835dda76fc57688576ce6ed) |
| A 0.25 XLM payment sent after the server had stopped ([`78cdfb69…870c9d24`](https://stellar.expert/explorer/testnet/tx/78cdfb69ac8397ce72e8b3a05eb1edde4298673412cf637e2d0774bd870c9d24)), noted by the watchtower | [`0b18730f…6cbc9f79`](https://stellar.expert/explorer/testnet/tx/0b18730fd6b0246d1dfdf95d3b58264e771acfc5d875c2ff99141c866cbc9f79) |
| Its sender took it back after the silence; a second attempt was refused | [`59c5e038…904a1245`](https://stellar.expert/explorer/testnet/tx/59c5e03833f47b7ec20686ee22d896511afca0483aed67ad808f1777904a1245) |
| An earlier version, same treasury: a payer took back a whole 0.5 XLM payment | [`22558290…3e8bc975`](https://stellar.expert/explorer/testnet/tx/22558290fcc37b060dafb37f7453f35e7ee11c0ce5107e028b5eaedb3e8bc975) |
| Main treasury after the upgrade: a deposit to an unknown id returned with `give_back`, which also blocks any later note for it | [`5c0c80fc…8784f550`](https://stellar.expert/explorer/testnet/tx/5c0c80fc552b9fe7c6c1341f6954a81dd8e027d758903c20901edbf78784f550) |
| **Second attester**, 29 Dec, main treasury: a 1.5 XLM invoice paid at an address whose id is the hash of its terms | [`3a014d93…aa9895c1`](https://stellar.expert/explorer/testnet/tx/3a014d9386496c078108920e05f3b41ab41af831ddc9a6485c8f5c79aa9895c1) |
| The watchtower noted that deposit, the operator's matching record was accepted, the merchant was paid out | [`0f21091c…9b0a3bf6`](https://stellar.expert/explorer/testnet/tx/0f21091c67ab4f211a2ccd537e4c91421bb68fd6cff39f55ed756b149b0a3bf6) / [`f9da3c1e…c10a258b`](https://stellar.expert/explorer/testnet/tx/f9da3c1ef85727d478e0c1c3ce31599aae5286398f96df55108919fdc10a258b) / [`8a882f7d…d87c40fd`](https://stellar.expert/explorer/testnet/tx/8a882f7d3db6cfb8bf735052748fcc2ee2212ffb1dcd483adacfe882d87c40fd) |
| A 0.2 XLM payment that only the watchtower noted; eight attempts to record or return it falsely with the operator's key were refused in simulation ([README](../README.md#what-a-stolen-server-key-can-no-longer-do)) | [`e5fba152…80abacf5`](https://stellar.expert/explorer/testnet/tx/e5fba1525aee1fb19cd194b140fe57d3da1f21903f264e324b8c7d2480abacf5) / [`934f28c8…7f63974c`](https://stellar.expert/explorer/testnet/tx/934f28c88169830c2d9b8f7e9eab3e64f093466315985b80914f35ef7f63974c) |
| It was then returned to its sender, the only address the contract would send it to | [`5d8ab849…3372d0ce`](https://stellar.expert/explorer/testnet/tx/5d8ab849367349477998c21dd0f5ca36b3bb1b6dc34fd8f0d18344143372d0ce) |
| A payment to an address the server that saw it did not know: noted by the watchtower, then refunded to its sender by that server's automatic refund | [`53cfd8e1…0bf416db`](https://stellar.expert/explorer/testnet/tx/53cfd8e13f14d4f90b33d61e70e64899214330719b2a10032e8603270bf416db) / [`bfdd65e2…54cc800e`](https://stellar.expert/explorer/testnet/tx/bfdd65e294e30662bbf22971df596414ab93094990ea97367db3fc8e54cc800e) / [`c9b28540…4bdf92f1`](https://stellar.expert/explorer/testnet/tx/c9b28540bb295f4cd2cddad940bdd196137422a9771b1cfbee1cf3794bdf92f1) |
| Two deposits to one address, for the fee table: notes, first record, later record, payout | [`6386f7f8…dc153dd4`](https://stellar.expert/explorer/testnet/tx/6386f7f8a5c0c9452e5c5abd760294f7c27978bad9481c24b395b7d1dc153dd4) / [`7a2f51c2…bd12888d`](https://stellar.expert/explorer/testnet/tx/7a2f51c26910ff5ad7e3db35f912ace70d9f7d5dc6f3fc5bbf4a5ee0bd12888d) / [`df3bf085…55e7f9b1`](https://stellar.expert/explorer/testnet/tx/df3bf08570dc7598d03a60b40510196f9a17be68cd102215162a6fe055e7f9b1) / [`1a212b06…d830ee1e`](https://stellar.expert/explorer/testnet/tx/1a212b06a1e868eb2724c6d115150c4c194db8df2b39a64f51daf918d830ee1e) / [`c1ec6f65…c2f2c14c`](https://stellar.expert/explorer/testnet/tx/c1ec6f6540a4cac18f31b28e6cc5f180036b9e0c09dd92748cfbfdf2c2f2c14c) |
| **Guardian** (CAP-87), 29 Dec, on a trial treasury [`CCZMV3XE…45YLBD76`](https://stellar.expert/explorer/testnet/contract/CCZMV3XEKRPPKXE62DG3PMGME3XYOLG3F32JTWPAHZIRXIBG45YLBD76) running the code the main treasury had that morning (`1d5aab35…e2e39853`): the admin put code changes behind an ML-DSA-65 key | [`721e8b77…bfd8c3c3`](https://stellar.expert/explorer/testnet/tx/721e8b77c74269a658c6ea4865cb97bb3f1862d0c62e3fee599b6f65bfd8c3c3) |
| The code replaced with the admin's signature and the guardian's, which the network verified | [`e278efc9…f750793f`](https://stellar.expert/explorer/testnet/tx/e278efc9bc3393f433c2e823e3f9d34ae83a08832c5abfe7d41ee7eff750793f) |
| The guardian replaced by another key, approved by the first | [`3df54adf…7de78fdb`](https://stellar.expert/explorer/testnet/tx/3df54adf551582cf506ad147fb9a4e199f2fd8cb9a898008328c4f037de78fdb) |
| **Guardian on the main treasury**, 30 Dec: the admin put every rule change (code, operator, watchtower, waiting period) behind an ML-DSA-65 key | [`9efd63b1…4076bac4`](https://stellar.expert/explorer/testnet/tx/9efd63b165bab843dd287e319dcbd09aa7f8c4dcb56a994e51db12c44076bac4) |
| The watchtower re-appointed with the admin's signature and the guardian's, verified by the network. The admin alone trying the same, or `set_operator`, `set_reclaim_after` or `upgrade`, is refused with contract error 12 (`npm run verify:solvency` tries it on every run) | [`5b4259cc…e5ac467d`](https://stellar.expert/explorer/testnet/tx/5b4259cc98a3c6699777e1aff1f20cab8fd5a546ccd53d3bf88ba456e5ac467d) |
| **Solvency**, 30 Dec, first payment on the new code: a 0.3 XLM invoice paid, noted by the watchtower (counted as owed to its sender), recorded (moved to owed to the invoice), paid out. `solvency(XLM)` reads 0 pending again afterwards, and all 89 invoices add up to the contract's own total | [`2bde243a…f4d3ddc3`](https://stellar.expert/explorer/testnet/tx/2bde243aad71f363ecc36a059aee6f88716b9ac0a72bbf358ff4f19bf4d3ddc3) / [`19cd72e7…5784eef7`](https://stellar.expert/explorer/testnet/tx/19cd72e70db827400c0b91f3b461280f3eed6129ecebdca6c514034d5784eef7) / [`124458e2…43618d5e`](https://stellar.expert/explorer/testnet/tx/124458e238150611a8eb8cdb953d06c8ac0814330b2524566500630d43618d5e) / [`d62df937…75e241af`](https://stellar.expert/explorer/testnet/tx/d62df93788ac4c9793f4b5ecb59af133dfd54446f52edaab47b4830475e241af) |
| **Varial 5.55.0 through the wallet chooser**, 29 Dec, recorded on video: "Pay with your wallet", Varial picked in the chooser, the signing request checked (Test Net, one `transfer` to the invoice's `W...` address, the exact amount) and confirmed. A 1.25 XLM invoice, then an Orbit Market order whose payout split 95/5 | [`2edd710e…9c876e24`](https://stellar.expert/explorer/testnet/tx/2edd710eda1c0e6a1ed859237e7b3a0ab387305887616b12ffea0b2c9c876e24) / [`d159bc65…bc0849b6`](https://stellar.expert/explorer/testnet/tx/d159bc65a44d90ff9633446cef9f398352c2887791a951919004fe15bc0849b6) |
| **Orbit Market** (`/market`), 29 Dec: a $0.40 listing from a seller's shop, paid as 3.4782609 XLM to the order's own address, then one `settle` paying the seller 3.3043478 XLM (95%) and the platform 0.1739131 XLM (5%), the shares bound into that address | [`7f85528d…439f8701`](https://stellar.expert/explorer/testnet/tx/7f85528d06eb9a731f799cca91a280dddd7d3c11b0fcee9a3890f441439f8701) / [`1945b967…cc680101`](https://stellar.expert/explorer/testnet/tx/1945b96784d89079a67985eacd83b41b84369353b46779ab0471bcbbcc680101) |
| **Example shop:** a $0.10 order paid as 0.868033 XLM; the shop released the licence key on the signed webhook | [`a75e36dd…ff3423f4`](https://stellar.expert/explorer/testnet/tx/a75e36ddc3adb9cd092e950f8a8983cc00f229a0974239202292217cff3423f4) |
| Example shop: 0.5 XLM membership payment that opened the members-only page | [`64237c40…3b96eefb`](https://stellar.expert/explorer/testnet/tx/64237c402ea60dc49b912d430d26ef2e4f917f79dadfd339f1acdf9b3b96eefb) |

Rows above the bold ones were made before the contract was upgraded to enforce payout rules; the address is
the same.

Open a payment tx and look at the `transfer` event: the `to` topic is the base `C...` treasury and the data
map carries `to_muxed_id`, which is the invoice.

Earlier runs used a first version of the treasury without split payouts, at
[`CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U`](https://stellar.expert/explorer/testnet/contract/CANUDOPGFVE23TRW4YNSY3HSUKUJ6DM2ZY5YSLJJ3UJ3UAJLAPY2EI5U). The USDC invoice
([`89fc332a…f9c22215`](https://stellar.expert/explorer/testnet/tx/89fc332a889a25d0d0a1873117750ba251b617dd4445a5e935d1faa5f9c22215)) and its USDC payout
([`0a038ee6…cdf614ea`](https://stellar.expert/explorer/testnet/tx/0a038ee61081166ca0f80ccac28bc432ed5b9a47f6a05d110bf50430cdf614ea)) were made there. It has been emptied.

## Verify it on testnet

**Dashboard.** `npm run demo`, open http://127.0.0.1:3000 and:

1. Click **Create merchant** (the payout address is prefilled with the demo account).
2. Click **Create invoice**, then **Checkout ↗** to open the customer's page.
3. On the checkout page click **Pay … (test wallet)**. Within ~5–10 s it flips to a green tick; back on the
   dashboard the row is `PAID` with a Stellar Expert link and a `DELIVERED` signed webhook.
4. Click **Pay out** to sweep the funds from the treasury to the payout address.

**Pay half** produces `UNDERPAID`; **Send extra** on a paid invoice produces `OVERPAID` and, a few seconds
later, a "↩ refunded" link. Fill in **Split with address** to see a multi-party payout, and open
**Pay-per-request demo** for the HTTP 402 flow.
For USDC invoices run `npm run fund:usdc` once: it gives the demo payer testnet USDC by swapping test XLM.

**CLI (no browser).**

```bash
npm run demo:e2e
```

Creates a merchant and an invoice, round-trips the `W...` address through `/api/decode`, submits a real SAC
transfer, waits for the poller, checks the webhook HMAC, then pays the merchant out of the treasury and checks
the `invoice.settled` webhook. It prints both tx hashes.

**Your own wallet.** Send the invoice's asset to its `W...` address from a wallet/SDK that supports CAP-84
(e.g. `@stellar/stellar-sdk` ≥ 17). The poller picks it up the same way.

**curl.**

```bash
KEY=$(curl -s localhost:3000/api/merchants -H 'content-type: application/json' \
  -d '{"name":"My Shop","payoutAddress":"G...your account..."}' | jq -r .apiKey)

curl -s localhost:3000/api/invoices -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "orderRef": "ORDER-1", "asset": "USDC", "expectedAmount": "12.50",
  "webhookUrl": "http://127.0.0.1:3000/api/demo-webhook"
}'
# open http://127.0.0.1:3000/pay/<id>, or:
curl -s -X POST localhost:3000/api/invoices/<id>/pay-test
curl -s localhost:3000/api/invoices -H "authorization: Bearer $KEY"
curl -s -X POST localhost:3000/api/invoices/<id>/settle -H "authorization: Bearer $KEY"
```
