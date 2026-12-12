import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { describeMongoFailure, formatMongoFailure, getMongoClient, redactMongoSecrets, requireMongoDbName } from "@/lib/chat/mongo";

describe("mongo failure details", () => {
  it("removes a connection string from a driver message", () => {
    const secret = "mongodb+srv://dbuser:s3cret-pass@cluster0.example.mongodb.net/admin";
    const report = describeMongoFailure(
      Object.assign(new Error(`Could not connect using ${secret}`), {
        name: "MongoServerSelectionError",
        code: undefined,
        reason: {
          type: "ReplicaSetNoPrimary",
          servers: new Map([
            [
              "cluster0-shard-00-00.example.mongodb.net:27017",
              { type: "Unknown", error: new Error(`timed out for ${secret}`) },
            ],
          ]),
        },
        cause: new Error("querySrv ENOTFOUND _mongodb._tcp.cluster0.example.mongodb.net"),
      }),
    );
    const formatted = formatMongoFailure(report);
    assert.equal(formatted.includes("s3cret-pass"), false);
    assert.equal(formatted.includes("dbuser"), false);
    assert.equal(formatted.includes(secret), false);
    assert.match(formatted, /category=dns/);
    assert.match(formatted, /code=none/);
    assert.match(formatted, /topology: ReplicaSetNoPrimary/);
    assert.match(formatted, /cluster0-shard-00-00.example.mongodb.net:27017/);
    assert.match(formatted, /querySrv ENOTFOUND/);
  });

  it("classifies Atlas TLS rejection of a blocked address as IP access", () => {
    const report = describeMongoFailure(
      new Error(
        "084A0000:error:0A000438:SSL routines:ssl3_read_bytes:tlsv1 alert internal error:ssl alert number 80",
      ),
    );
    assert.equal(report.category, "ip_access");
  });

  it("classifies an Atlas IP access failure", () => {
    const report = describeMongoFailure(
      new Error(
        "Could not connect to any servers in your MongoDB Atlas cluster. One common reason is that you're trying to access the database from an IP that isn't whitelisted.",
      ),
    );
    assert.equal(report.category, "ip_access");
    assert.equal(redactMongoSecrets("plain host only"), "plain host only");
  });

  it("names MONGODB_URI when the connection string is missing", () => {
    const previous = process.env.MONGODB_URI;
    delete process.env.MONGODB_URI;
    try {
      assert.throws(() => getMongoClient(), { message: "Missing MONGODB_URI." });
    } finally {
      if (previous === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previous;
    }
  });

  it("names MONGODB_DB_NAME when the database name is missing", () => {
    const previous = process.env.MONGODB_DB_NAME;
    delete process.env.MONGODB_DB_NAME;
    try {
      assert.throws(requireMongoDbName, { message: "Missing MONGODB_DB_NAME." });
    } finally {
      if (previous === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = previous;
    }
  });
});
