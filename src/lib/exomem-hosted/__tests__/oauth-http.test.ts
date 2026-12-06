import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientNetworkBlockKey, clientNetworkKey, clientNetworkPrefixKey } from "../oauth-http";

describe("clientNetworkKey", () => {
  it("keys an IPv6 caller by its /64, so one host cannot rotate through its own addresses", () => {
    assert.equal(clientNetworkKey("2001:db8:1:2::1"), clientNetworkKey("2001:0db8:1:2:ffff:0:0:9"));
    assert.equal(clientNetworkKey("2001:db8:1:2::1"), "2001:db8:1:2::/64");
    assert.notEqual(clientNetworkKey("2001:db8:1:2::1"), clientNetworkKey("2001:db8:1:3::1"));
    assert.equal(clientNetworkKey("::1"), "0:0:0:0::/64");
  });

  it("keeps one key per IPv4 host, including an IPv4-mapped IPv6 address", () => {
    assert.equal(clientNetworkKey("192.0.2.7"), "192.0.2.7");
    assert.notEqual(clientNetworkKey("::ffff:192.0.2.7"), clientNetworkKey("::ffff:192.0.2.8"));
    assert.equal(clientNetworkKey("unavailable"), "unavailable");
  });
});

describe("clientNetworkPrefixKey", () => {
  it("keys an IPv6 caller by its /48, so the /64s of one holder share a key", () => {
    assert.equal(clientNetworkPrefixKey("2001:db8:1:2::1"), "2001:db8:1::/48");
    assert.equal(
      clientNetworkPrefixKey("2001:db8:1:2::1"),
      clientNetworkPrefixKey("2001:0db8:1:ffff:0:0:0:9")
    );
    assert.notEqual(
      clientNetworkPrefixKey("2001:db8:1:2::1"),
      clientNetworkPrefixKey("2001:db8:2:2::1")
    );
  });

  it("has no prefix for IPv4, an IPv4-mapped IPv6 address or a value that is not an address", () => {
    assert.equal(clientNetworkPrefixKey("192.0.2.7"), null);
    assert.equal(clientNetworkPrefixKey("::ffff:192.0.2.7"), null);
    assert.equal(clientNetworkPrefixKey("unavailable"), null);
  });
});

describe("clientNetworkBlockKey", () => {
  it("groups a stranger's addresses by the block one network owns, so rotating them buys no budget", () => {
    assert.equal(clientNetworkBlockKey("198.51.100.7"), "198.51.100.0/24");
    assert.equal(clientNetworkBlockKey("::ffff:198.51.100.200"), "198.51.100.0/24");
    assert.equal(clientNetworkBlockKey("2001:db8:1:2::1"), "2001:db8:1::/48");
    assert.equal(clientNetworkBlockKey("unavailable"), "unavailable");
  });
});
