import assert from "node:assert/strict";

// Forward real loopback backend responses. Release the first browser body
// separately from its headers so the mutator has already compared the ETag.
export function holdPlaybackLidarBody(backend, path) {
  const bodyGate = Promise.withResolvers();
  const reads = [];
  return {
    reads,
    release: bodyGate.resolve,
    plugin: {
      name: "held-playback-lidar-body",
      configureServer({ middlewares }) {
        middlewares.use(async (req, res, next) => {
          if (req.method !== "GET" || req.url !== path) return next();
          try {
            const first = reads.length === 0;
            const read = { etag: null, bodySent: false };
            reads.push(read);
            const upstream = await fetch(`${backend}${path}`);
            assert.equal(upstream.status, 200);
            read.etag = upstream.headers.get("ETag");
            const body = await upstream.text();
            if (first)
              assert.deepEqual(JSON.parse(body), { lidar_keyframe: null });
            res.writeHead(upstream.status, {
              "Content-Type": upstream.headers.get("Content-Type"),
              ETag: read.etag,
            });
            res.flushHeaders();
            if (first) await bodyGate.promise;
            read.bodySent = true;
            res.end(body);
          } catch (error) {
            next(error);
          }
        });
      },
    },
  };
}
