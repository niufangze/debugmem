console.log("node " + process.versions.node);
console.log("electron " + process.versions.electron);
for (const m of ["node:sqlite","node:fs","node:crypto"]) {
  try { const x = require(m); console.log(m + " OK " + (m.includes("sqlite") ? typeof x.DatabaseSync : "")); }
  catch (e) { console.log(m + " FAIL " + e.message); }
}
console.log("fetch " + typeof fetch);
