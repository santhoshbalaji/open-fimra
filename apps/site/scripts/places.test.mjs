import assert from "node:assert/strict";
import test from "node:test";
import { commonNames } from "../src/lib/portal/district-names.ts";
import { commonlyCalled, matchesName } from "../src/lib/portal/names.ts";
import { isPlaceKey, isPlaceList, placeByCode, placeKey } from "../src/lib/portal/place-key.ts";

test("a district keeps its state when both have the same kind of code", async () => {
  const states = [{ name: "Demo State", lgd_code: "999" }, { name: "Quiet Territory", lgd_code: "98" }];
  const district = { name: "Still District", lgd_code: "98" };
  const areas = {
    index: { states },
    districts: async state => state.lgd_code === "999" ? [district, { name: "Demo District", lgd_code: "9999" }] : [],
    shard: async prefix => prefix === "98" ? [states[1], { ...district, state_lgd_code: "999" }] : [{ name: "Demo District", lgd_code: "9999", state_lgd_code: "999" }],
  };
  assert.equal((await placeByCode(areas, "98")).name, "Quiet Territory");
  const found = await placeByCode(areas, "999-98");
  assert.equal(found.name, "Still District");
  assert.equal(found.state_name, "Demo State");
  assert.equal(placeKey(found), "999-98");
  assert.equal(placeKey(await placeByCode(areas, "9999")), "999-9999", "An older link has the code of the district alone");
  assert.equal(await placeByCode(areas, "98-9999"), undefined, "The district is not in that state");
  for (const key of ["98", "999-98"]) assert.ok(isPlaceKey(key));
  for (const key of ["", "0", "999-", "-98", "999-98-1", "top", 98, null]) assert.ok(!isPlaceKey(key), String(key));
  assert.ok(isPlaceList("98,999-98") && !isPlaceList("98,") && !isPlaceList(Array(21).fill("98").join()));
});

test("search does not depend on case, spaces or hyphens", () => {
  for (const typed of ["north demo-hills", "NORTH DEMO HILLS", "northdemohills", "North  Demo", "demohills", "demo hills", "hills", "nor"]) {
    assert.ok(matchesName(typed, "NORTH DEMO HILLS"), typed);
    assert.ok(matchesName(typed, "North Demo-Hills"), typed);
  }
  for (const typed of ["", " ", "emo", "south demo", "hills north x"]) assert.ok(!matchesName(typed, "North Demo Hills"), typed);
  assert.ok(matchesName("44", "Demo District", "449") && !matchesName("49", "Demo District", "449"));
});

test("a common name finds the district that has another official name", () => {
  const codes = typed => commonlyCalled(typed).map(([code]) => code);
  for (const [typed, code] of [["Angul", "344"], ["Keonjhar", "361"], ["sundargarh", "373"], ["Cuttack", "350"], ["KUTCH", "449"]]) {
    assert.deepEqual(codes(typed), [code], typed);
  }
  assert.deepEqual(codes("ku"), [], "Two letters fit too many names");
});

test("the common names are clean", () => {
  const seen = new Map();
  for (const [code, names] of Object.entries(commonNames)) {
    assert.match(code, /^[1-9]\d*$/);
    assert.ok(names.length, code);
    for (const name of names) {
      const plain = name.toLowerCase().replace(/[^a-z]/g, "");
      assert.ok(!seen.has(plain), `${name} names ${seen.get(plain)} and ${code}`);
      seen.set(plain, code);
    }
  }
});

