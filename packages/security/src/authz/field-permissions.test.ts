import { describe, expect, it } from "vitest";
import { FieldPermissions } from "./field-permissions.js";

const fields = new FieldPermissions([{
  objectType: "Patient",
  alwaysVisible: ["id", "name"],
  fieldsByRole: { clinician: ["notes", "contact"], clerk: ["address"], "a,b": ["address"] },
}]);
const patient = { _id: "p1", id: "p1", name: "N", notes: "secret", contact: { phone: "1" }, address: "A" };

describe("FieldPermissions", () => {
  it("shows a role its fields and those that are always visible, and says which others there are", () => {
    expect(fields.redact(["clerk"], "Patient", patient)).toEqual({
      data: { ...patient, notes: null, contact: null }, _redactedFields: ["notes", "contact"],
    });
    expect(fields.redact([], "Patient", patient)._redactedFields).toEqual(["notes", "contact", "address"]);
  });

  it("shows somebody with several roles the fields of each", () => {
    expect(fields.redact(["clerk", "clinician"], "Patient", patient)._redactedFields).toEqual([]);
  });

  it("takes the name of a role as it is", () => {
    for (const role of ["Clinician", "clin", "clinician ", "constructor", "toString", "__proto__", "a", "b"]) {
      expect([...fields.visible([role], "Patient")!], role).toEqual(["id", "name"]);
    }
    expect(fields.visible(["a", "b"], "Patient")!.has("address")).toBe(false);
    expect(fields.visible(["a,b"], "Patient")!.has("address")).toBe(true);
  });

  it("hides nothing of a type without such a rule", () => {
    expect(fields.visible(["clerk"], "Ward")).toBeUndefined();
    expect(fields.redact(["clerk"], "Ward", { notes: "n" })).toEqual({ data: { notes: "n" }, _redactedFields: [] });
  });

  it("gives a copy to the last value", () => {
    const { data } = fields.redact(["clinician"], "Patient", patient);
    data.contact.phone = "2";
    expect(patient.contact.phone).toBe("1");
  });
});
