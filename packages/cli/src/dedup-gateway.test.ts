import http from "node:http";
import { describe, expect, it } from "vitest";
import {
  startDedupGatewayServer,
  validateGatewayRequestSecurity,
} from "./dedup-gateway.js";

function rawHttpGet(options: {
  readonly port: number;
  readonly path: string;
  readonly headers: Record<string, string>;
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: "GET",
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("dedup-gateway loopback security guard", () => {
  it("accepts strict IPv4 (127.0.0.0/8), localhost, *.localhost, and IPv6 loopback Host headers and rejects missing/empty or DNS-rebound Host headers", () => {
    for (const validHost of [
      "127.0.0.1",
      "127.0.0.1:18792",
      "127.0.0.2:18792",
      "127.255.255.254",
      "localhost",
      "LOCALHOST:18792",
      "app.localhost",
      "sub.agent.localhost:18792",
      "[::1]",
      "[::1]:18792",
    ]) {
      expect(
        validateGatewayRequestSecurity(
          { url: "/health", headers: { host: validHost } },
          "127.0.0.1",
        ),
      ).toEqual({ ok: true });
    }

    // Missing or empty Host headers MUST be rejected with 403 forbidden_host.
    expect(
      validateGatewayRequestSecurity({ url: "/health", headers: {} }, "127.0.0.1"),
    ).toEqual({
      ok: false,
      status: 403,
      error: "forbidden_host",
    });
    expect(
      validateGatewayRequestSecurity(
        { url: "/health", headers: { host: "   " } },
        "0.0.0.0",
      ),
    ).toEqual({
      ok: false,
      status: 403,
      error: "forbidden_host",
    });

    for (const badHost of [
      "[::1].evil.com",
      "[::1].evil.com:18792",
      "[::1]:18792.evil.com",
      "[::1]:abc",
      "[127.0.0.1]:18792",
      "[evil.com]:18792",
      "127.999.0.1:18792",
      ".localhost:18792",
      "127.0.0.1.evil.com",
      "localhost.evil.com:18792",
      "evil.com:18792",
    ]) {
      expect(
        validateGatewayRequestSecurity(
          { url: "/health", headers: { host: badHost } },
          "127.0.0.1",
        ),
      ).toEqual({
        ok: false,
        status: 403,
        error: "forbidden_host",
      });
    }

    // Wildcard binds (0.0.0.0 / :: / [::]) accept loopback & IP literals, but reject DNS-rebound domains.
    for (const wildcardBind of ["0.0.0.0", "::", "[::]"]) {
      for (const allowedHost of [
        "127.0.0.2:18792",
        "api.localhost:18792",
        "192.168.1.42:18792",
        "[fd00::1]:18792",
      ]) {
        expect(
          validateGatewayRequestSecurity(
            { url: "/health", headers: { host: allowedHost } },
            wildcardBind,
          ),
        ).toEqual({ ok: true });
      }
      for (const reboundDomain of [
        "evil.com",
        "evil.com:18792",
        "rebind.attacker.net:18792",
      ]) {
        expect(
          validateGatewayRequestSecurity(
            { url: "/health", headers: { host: reboundDomain } },
            wildcardBind,
          ),
        ).toEqual({
          ok: false,
          status: 403,
          error: "forbidden_host",
        });
      }
    }
  });

  it("enforces Sec-Fetch-Site and Origin guards on live HTTP requests", async () => {
    const gateway = await startDedupGatewayServer({
      upstreamBaseUrl: "http://127.0.0.1:9/v1",
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const okSameOrigin = await rawHttpGet({
        port: gateway.port,
        path: "/health",
        headers: {
          Host: `[::1]:${String(gateway.port)}`,
          Origin: `http://[::1]:${String(gateway.port)}`,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      expect(okSameOrigin.status).toBe(200);

      const okNone = await rawHttpGet({
        port: gateway.port,
        path: "/health",
        headers: {
          Host: `127.0.0.1:${String(gateway.port)}`,
          "Sec-Fetch-Site": "none",
        },
      });
      expect(okNone.status).toBe(200);

      const badIpv6Rebind = await rawHttpGet({
        port: gateway.port,
        path: "/health",
        headers: {
          Host: `[::1].evil.com:${String(gateway.port)}`,
        },
      });
      expect(badIpv6Rebind.status).toBe(403);
      expect(JSON.parse(badIpv6Rebind.body)).toEqual({
        error: "forbidden_host",
      });

      const badCrossSite = await rawHttpGet({
        port: gateway.port,
        path: "/health",
        headers: {
          Host: `127.0.0.1:${String(gateway.port)}`,
          "Sec-Fetch-Site": "cross-site",
        },
      });
      expect(badCrossSite.status).toBe(403);
      expect(JSON.parse(badCrossSite.body)).toEqual({
        error: "forbidden_sec_fetch_site",
      });

      const badSameSite = await rawHttpGet({
        port: gateway.port,
        path: "/health",
        headers: {
          Host: `127.0.0.1:${String(gateway.port)}`,
          "Sec-Fetch-Site": "same-site",
        },
      });
      expect(badSameSite.status).toBe(403);
      expect(JSON.parse(badSameSite.body)).toEqual({
        error: "forbidden_sec_fetch_site",
      });

      const badNullOrigin = await rawHttpGet({
        port: gateway.port,
        path: "/health",
        headers: {
          Host: `127.0.0.1:${String(gateway.port)}`,
          Origin: "null",
        },
      });
      expect(badNullOrigin.status).toBe(403);
      expect(JSON.parse(badNullOrigin.body)).toEqual({
        error: "forbidden_origin",
      });
    } finally {
      await gateway.close();
    }
  });
});
