import { describe, expect, it } from "vitest";
import { signRequest } from "@byob-sync/store-s3";

/**
 * Vectors from AWS's SigV4 test suite (awslabs/aws-c-auth,
 * tests/aws-signing-test-suite/v4): credentials AKIDEXAMPLE, region
 * us-east-1, service "service", time 2015-08-30T12:36:00Z.
 */
const base = {
  credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
  region: "us-east-1",
  service: "service",
  now: Date.UTC(2015, 7, 30, 12, 36, 0),
};
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("SigV4", () => {
  it("signs get-vanilla", async () => {
    const signed = await signRequest({ ...base, method: "GET", url: "https://example.amazonaws.com/", headers: {}, payloadHash: EMPTY_SHA256 });
    expect(signed.canonicalRequest).toBe([
      "GET", "/", "", "host:example.amazonaws.com", "x-amz-date:20150830T123600Z", "", "host;x-amz-date", EMPTY_SHA256,
    ].join("\n"));
    expect(signed.stringToSign).toBe([
      "AWS4-HMAC-SHA256", "20150830T123600Z", "20150830/us-east-1/service/aws4_request",
      "bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63",
    ].join("\n"));
    expect(signed.signature).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    expect(signed.headers["authorization"]).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, " +
      "Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    expect(signed.headers["x-amz-date"]).toBe("20150830T123600Z");
  });

  it("signs get-vanilla-query-order-key-case, sorting the query", async () => {
    const signed = await signRequest({
      ...base, method: "GET", url: "https://example.amazonaws.com/?Param2=value2&Param1=value1", headers: {}, payloadHash: EMPTY_SHA256,
    });
    expect(signed.canonicalRequest.split("\n")[2]).toBe("Param1=value1&Param2=value2");
    expect(signed.signature).toBe("b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
  });

  it("signs post-x-www-form-urlencoded, with the body hash as a signed header", async () => {
    const payloadHash = "9095672bbd1f56dfc5b65f3e153adc8731a4a654192329106275f4c7b24d0b6e";
    const signed = await signRequest({
      ...base, method: "POST", url: "https://example.amazonaws.com/", payloadHash,
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": "13", "x-amz-content-sha256": payloadHash },
    });
    expect(signed.canonicalRequest.split("\n").at(-2)).toBe("content-length;content-type;host;x-amz-content-sha256;x-amz-date");
    expect(signed.stringToSign.split("\n").at(-1)).toBe("b1edd1d03544c25390e32085d55b57acc9a3961bb59415ff86c45c3d89d16cfb");
    expect(signed.signature).toBe("d3875051da38690788ef43de4db0d8f280229d82040bfac253562e56c3f20e0b");
  });

  it("signs a session token, and an S3 key with characters that need escaping, as sent", async () => {
    const signed = await signRequest({
      ...base, credentials: { ...base.credentials, sessionToken: "token/with+chars=" },
      method: "GET", url: "https://example.amazonaws.com/bucket/a%20b/c%28d%29%2B.seg", headers: {}, payloadHash: EMPTY_SHA256,
    });
    expect(signed.canonicalRequest.split("\n")[1]).toBe("/bucket/a%20b/c%28d%29%2B.seg");
    expect(signed.headers["x-amz-security-token"]).toBe("token/with+chars=");
    expect(signed.canonicalRequest).toContain("x-amz-security-token:token/with+chars=");
  });
});
