/** @jest-environment node */
const { promoteToSuperAdmin } = require("./bootstrap-admin");

function fakeSql(promotedRows) {
  const queries = [];
  const tx = async (strings) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(q);
    return q.startsWith("UPDATE") ? promotedRows : [];
  };
  return { queries, sql: { begin: (fn) => fn(tx) } };
}

describe("bootstrap-admin promoteToSuperAdmin", () => {
  it("revokes sessions and API credentials in the promoting transaction", async () => {
    const { sql, queries } = fakeSql([{ id: "u1" }]);
    await expect(promoteToSuperAdmin(sql, "u1")).resolves.toBe(true);
    expect(queries).toHaveLength(7);
    expect(queries[0]).toContain("UPDATE");
    expect(queries.join("\n")).toMatch(/DELETE FROM session[\s\S]*oauth_access_token[\s\S]*oauth_refresh_token[\s\S]*oauth_consent[\s\S]*device_authorizations[\s\S]*apikey/);
    expect(queries[queries.length - 1]).toContain("job_id IS NULL");
  });

  it("does nothing when the user is already a super admin", async () => {
    const { sql, queries } = fakeSql([]);
    await expect(promoteToSuperAdmin(sql, "u1")).resolves.toBe(false);
    expect(queries).toHaveLength(1);
  });
});
