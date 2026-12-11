import bs58 from "bs58";
import nacl from "tweetnacl";
import { bodyHash, boundAuthMessage, legacyAuthMessage } from "../wallet-auth.js";

/** A real keypair that signs walletAuth headers, both schemes. */
export function testWallet() {
    const kp = nacl.sign.keyPair();
    const address = bs58.encode(kp.publicKey);
    const sign = (text: string) =>
        Buffer.from(nacl.sign.detached(new TextEncoder().encode(text), kp.secretKey)).toString("base64");
    return {
        address,
        /** Legacy `dream-ai:<address>:<ts>` headers. */
        legacy(ts = Date.now()): Record<string, string> {
            return {
                "X-Wallet-Address": address,
                "X-Wallet-Signature": sign(legacyAuthMessage(address, String(ts))),
                "X-Timestamp": String(ts),
                "Content-Type": "application/json",
            };
        },
        /** v1 headers bound to one method, path and body (the exact bytes sent). */
        bound(method: string, path: string, ts = Date.now(), body = ""): Record<string, string> {
            return {
                "X-Wallet-Address": address,
                "X-Wallet-Signature": sign(boundAuthMessage(address, String(ts), method, path, bodyHash(body))),
                "X-Timestamp": String(ts),
                "X-Wallet-Auth": "v1",
                "Content-Type": "application/json",
            };
        },
    };
}
