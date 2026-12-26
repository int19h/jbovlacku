import assert from "node:assert/strict";
import test from "node:test";
import { trustedProxyAddresses } from "../../../apps/server/src/assistance.ts";

test("trusted proxy addresses accept spaces around comma-separated addresses and CIDR ranges", () => {
  assert.deepEqual(
    trustedProxyAddresses("127.0.0.1, 10.0.0.0/8 , ::1, fd00::/8"),
    ["127.0.0.1", "10.0.0.0/8", "::1", "fd00::/8"],
  );
  assert.deepEqual(trustedProxyAddresses(" , "), []);
  assert.throws(
    () => trustedProxyAddresses("127.0.0.1, 10.0.0.0/33"),
    /JVC_TRUSTED_PROXY_ADDRESSES/,
  );
  assert.throws(
    () => trustedProxyAddresses("127.0.0.1, localhost"),
    /JVC_TRUSTED_PROXY_ADDRESSES/,
  );
});
