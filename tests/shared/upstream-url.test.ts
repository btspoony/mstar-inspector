import { describe, expect, test } from "bun:test";
import {
  isBlockedUpstreamHostname,
  validateUpstreamBaseUrl,
} from "../../packages/shared/src/upstream-url";

describe("validateUpstreamBaseUrl — allowed", () => {
  test.each([
    ["https://api.example.com/v1", "api.example.com"],
    ["https://API.Example.com/v1", "api.example.com"],
    ["https://api.example.com.:443/v1", "api.example.com"],
    ["https://1.1.1.1/v1", "1.1.1.1"],
    ["https://8.8.8.8/v1", "8.8.8.8"],
    ["https://[2606:4700:4700::1111]/v1", "[2606:4700:4700::1111]"],
  ])("accepts %s", (raw, expectedHostname) => {
    const check = validateUpstreamBaseUrl(raw);
    expect(check.ok).toBe(true);
    if (check.ok) {
      expect(check.url.protocol).toBe("https:");
      expect(check.url.hostname).toBe(expectedHostname);
    }
  });
});

describe("validateUpstreamBaseUrl — rejected", () => {
  test.each([
    ["empty", ""],
    ["not a url", "not a url"],
    ["http", "http://api.example.com/v1"],
    ["ftp", "ftp://api.example.com/v1"],
    ["user and pass", "https://user:pass@api.example.com/v1"],
    ["user only", "https://user@api.example.com/v1"],
    ["localhost", "https://localhost/v1"],
    ["localhost trailing dot", "https://localhost./v1"],
    ["sub.localhost", "https://api.localhost/v1"],
    ["dot local", "https://foo.local/v1"],
    ["dot internal", "https://foo.internal/v1"],
    ["metadata.google.internal", "https://metadata.google.internal/computeMetadata/v1"],
    ["metadata.google.internal trailing dot", "https://metadata.google.internal./"],
    ["metadata.goog", "https://metadata.goog/"],
    ["single label intranet", "https://intranet"],
    ["single label foo", "https://foo"],
    ["loopback 127.0.0.1", "https://127.0.0.1/v1"],
    ["loopback 127.1.2.3", "https://127.1.2.3/v1"],
    ["rfc1918 10.0.0.1", "https://10.0.0.1/v1"],
    ["rfc1918 172.16.0.1", "https://172.16.0.1/v1"],
    ["rfc1918 172.31.255.255", "https://172.31.255.255/v1"],
    ["rfc1918 192.168.1.1", "https://192.168.1.1/v1"],
    ["cgnat 100.64.0.1", "https://100.64.0.1/v1"],
    ["metadata 100.100.100.200", "https://100.100.100.200/latest/meta-data"],
    ["link-local 169.254.169.254", "https://169.254.169.254/latest/meta-data"],
    ["unspecified 0.0.0.0", "https://0.0.0.0/v1"],
    ["this-network 0.1.2.3", "https://0.1.2.3/v1"],
    ["this-network 0.255.255.255", "https://0.255.255.255/v1"],
    ["multicast 224.0.0.1", "https://224.0.0.1/v1"],
    ["reserved 240.0.0.0", "https://240.0.0.0/v1"],
    ["reserved 255.255.255.255", "https://255.255.255.255/v1"],
    ["ipv6 loopback", "https://[::1]/v1"],
    ["ipv6 unspecified", "https://[::]/v1"],
    ["ipv6 ula fc00", "https://[fc00::1]/v1"],
    ["ipv6 ula fd00", "https://[fd00::1]/v1"],
    ["ipv6 metadata fd00:ec2::254", "https://[fd00:ec2::254]/latest/meta-data"],
    ["ipv6 link-local", "https://[fe80::1]/v1"],
    ["ipv6 multicast", "https://[ff02::1]/v1"],
    ["ipv4-mapped loopback", "https://[::ffff:127.0.0.1]/v1"],
    ["ipv4-mapped rfc1918", "https://[::ffff:10.0.0.1]/v1"],
    ["ipv4-mapped metadata", "https://[::ffff:169.254.169.254]/v1"],
    ["ipv4-mapped full form", "https://[0:0:0:0:0:ffff:192.168.1.1]/v1"],
    ["decimal ipv4 loopback", "https://2130706433/v1"],
    ["octal ipv4 loopback", "https://0177.0.0.1/v1"],
  ])("rejects %s", (_label, raw) => {
    expect(validateUpstreamBaseUrl(raw).ok).toBe(false);
  });
});

describe("isBlockedUpstreamHostname", () => {
  test.each([
    ["localhost", true],
    ["LOCALHOST", true],
    ["localhost.", true],
    ["api.localhost", true],
    ["foo.local", true],
    ["foo.local.", true],
    ["foo.internal", true],
    ["intranet", true],
    ["foo", true],
    ["foo.", true],
    ["metadata.google.internal", true],
    ["metadata.goog", true],
    ["127.0.0.1", true],
    ["10.1.2.3", true],
    ["172.16.0.1", true],
    ["172.31.0.1", true],
    ["192.168.0.1", true],
    ["100.64.0.1", true],
    ["169.254.1.1", true],
    ["0.0.0.0", true],
    ["0.1.2.3", true],
    ["0.255.255.255", true],
    ["224.0.0.1", true],
    ["240.0.0.0", true],
    ["255.255.255.255", true],
    ["::1", true],
    ["[::1]", true],
    ["fc00::1", true],
    ["fe80::1", true],
    ["::ffff:127.0.0.1", true],
    ["::ffff:7f00:1", true],
    ["fd00:ec2::254", true],
    ["", true],
    ["api.example.com", false],
    ["172.15.0.1", false],
    ["172.32.0.1", false],
    ["100.63.0.1", false],
    ["100.128.0.1", false],
    ["1.1.1.1", false],
    ["8.8.8.8", false],
    ["2606:4700:4700::1111", false],
  ])("%s → %s", (hostname, blocked) => {
    expect(isBlockedUpstreamHostname(hostname)).toBe(blocked);
  });
});
