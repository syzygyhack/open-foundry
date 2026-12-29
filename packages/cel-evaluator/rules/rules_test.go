package rules

import (
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/cel-go/common/types"
)

func str(text string) types.String { return types.String(text) }

// The facts that most cases are about. The wards of the patient and the pumps of the
// bed are not known, nor is the second of two visits' ward.
const facts = `{
	"values": {
		"patient": {"id": "p", "status": "ACTIVE", "nickname": null, "age": 41, "weight": 70.5,
			"bed": {"id": "b", "status": "FREE"}, "outer": {"id": "p", "bed": {"id": "b"}, "a": 1, "c": 2}, "visits": [{"id": "v1", "ward": "w"}, {"id": "v2"}]},
		"ward": {"id": "w", "name": "West"}, "none": null, "field": "wards", "yes": true, "no": false,
		"actor": {"id": "ann", "type": "user", "roles": ["nurse", "clinician"]},
		"now": "2026-06-01T12:00:00Z", "list": [1, 2, 3], "text": "Zoë 👩‍⚕️"
	},
	"unknown": [["patient", "wards"], ["patient", "bed", "pumps"], ["patient", "visits", "1", "ward"], ["patient", "outer", "bed", "hall"]]
}`

var variables = []string{"patient", "ward", "none", "field", "yes", "no", "actor", "now", "list", "text"}

func compile(t *testing.T, expression string) (*Rule, error) {
	t.Helper()
	compiler, err := NewCompiler()
	if err != nil {
		t.Fatal(err)
	}
	return compiler.Compile(Source{Expression: expression, Variables: variables})
}

// ask gives "yes", "no" or the error.
func ask(t *testing.T, expression, facts string) string {
	t.Helper()
	rule, err := compile(t, expression)
	if err != nil {
		return "refused: " + err.Error()
	}
	read, err := ReadFacts([]byte(facts))
	if err != nil {
		t.Fatal(err)
	}
	answer, err := rule.Evaluate(read)
	switch {
	case err != nil:
		return err.Error()
	case answer:
		return "yes"
	default:
		return "no"
	}
}

func TestRules(t *testing.T) {
	cases := []struct{ expression, want string }{
		{"patient.status == 'ACTIVE'", "yes"},
		{"patient.status != 'ACTIVE'", "no"},
		{"patient.nickname == null", "yes"},
		{"none == null", "yes"},
		{"none == null || none.status == 'x'", "yes"},
		{"none != null && none.status == 'x'", "no"},
		{"none.status == 'x'", "no such key: status"},
		{"patient.surname == 'x'", "no such key: surname"},
		// Null counts as absent.
		{"has(patient.nickname)", "no"},
		{"has(patient.surname)", "no"},
		{"has(patient.status)", "yes"},
		{"has(patient.bed.id)", "yes"},
		{"!has(patient.nickname) && !has(patient.bed.ward)", "yes"},
		{"[patient].exists(p, has(p.nickname))", "no"},
		{"has((yes ? patient : ward).nickname)", "no"},
		{"has(patient.surname.initial)", "no such key: surname"},
		// Whole numbers and others.
		{"patient.age * 2 == 82", "yes"},
		{"patient.age / 2 == 20", "yes"},
		{"patient.weight * 2.0 == 141.0", "yes"},
		{"patient.weight > 70", "yes"},
		{"patient.age < 41.5", "yes"},
		{"double(patient.age) * 1.5 == 61.5", "yes"},
		{"patient.age * 1.5 == 61.5", "no such overload"},
		{"size(text) == 8", "yes"},
		{"actor.hasRole('nurse')", "yes"},
		{"actor.hasRole('porter')", "no"},
		{"patient.hasRole('nurse')", "the roles of the actor were not given"},
		{"none.hasRole('nurse')", "the roles of the actor were not given"},
		{"timestamp(now) + duration('PT2H') == timestamp('2026-06-01T14:00:00Z')", "yes"},
		{"timestamp(now) - duration('P1DT1H30M5S') == timestamp('2026-05-31T10:29:55Z')", "yes"},
		{"duration('90m') == duration('PT1H30M')", "yes"},
		{"timestamp(now).getHours('Europe/London') == 13", "yes"},
		{"patient.status", "a rule answers yes or no, and this gave a string"},
		{"patient.status.matches('^A')", "yes"},
	}
	for _, c := range cases {
		if got := ask(t, c.expression, facts); got != c.want && (c.want == "yes" || c.want == "no" || !strings.Contains(got, c.want)) {
			t.Errorf("%s\n\tgave %s\n\twant %s", c.expression, got, c.want)
		}
	}
}

func TestRefusedWhenCompiled(t *testing.T) {
	cases := []struct{ expression, want string }{
		{"patient.status ==", "Syntax error"},
		{"", "Syntax error"},
		{"paitent.status == 'ACTIVE'", "undeclared reference to 'paitent'"},
		{"'ACTIVE'", "yes or no, and this gives a string"},
		{"1", "gives a int"}, {"[yes]", "gives a list"}, {"{'a': yes}", "gives a map"}, {"null", "gives a null"},
		{"size(patient.status)", "gives a int"},
		{"1 + 'a' == 2", "no matching overload"},
		{"size(google.protobuf.Value{struct_value: patient}) == 0", "cannot make a message"},
		{"yes || [1].exists(n, google.protobuf.Int64Value{value: n} == 1)", "cannot make a message"},
		{".patient.status == 'ACTIVE'", "write .patient without the dot"},
		{"[ward].exists(patient, .patient[patient.name] == true)", "write .patient without the dot"},
		{"yes || {'a': [size(.text)]}.a == [1]", "write .text without the dot"},
		{"has(patient)", "has() needs a field"},
		{"has(patient['status'])", "has() needs a field"},
		{"has_link(patient, 'AdmittedTo')", "undeclared reference to 'has_link'"},
		{"count_links(patient, 'AdmittedTo') > 0", "undeclared reference to 'count_links'"},
		{"actor.hasPermission('viewer', 'ward:w')", "undeclared reference to 'hasPermission'"},
		{"validateJsonSchema(patient, '{}')", "undeclared reference to 'validateJsonSchema'"},
		{"patient.status.matches('(')", "invalid matches argument"},
		{"timestamp('yesterday') < timestamp(now)", "invalid timestamp argument"},
	}
	for _, c := range cases {
		if _, err := compile(t, c.expression); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s\n\tgave %v\n\twant %s", c.expression, err, c.want)
		}
	}
}

// Nobody can say what a rule should answer when it depends on something unknown.
func TestNotKnown(t *testing.T) {
	const wards, pumps, ward, hall = "patient.wards", "patient.bed.pumps", "patient.visits.1.ward", "patient.outer.bed.hall"
	refused := map[string]string{
		"patient.wards == null":    wards,
		"patient.wards != null":    wards,
		"has(patient.wards)":       wards,
		"!has(patient.wards)":      wards,
		"size(patient.wards) == 0": wards,
		"patient.bed.pumps == []":  pumps,
		"patient['wards'] == null": wards,
		// On either side, and where CEL would not look.
		"patient.wards == null || true":                     wards,
		"true || patient.wards == null":                     wards,
		"false && patient.wards == null":                    wards,
		"yes ? true : patient.wards == null":                wards,
		"patient.wards.exists(w, w == 'x') || yes":          wards,
		"[1, 2].exists(n, n == 1 || patient.wards == null)": wards,
		"[patient.wards].size() == 1":                       wards,
		"{'a': patient.wards}.size() == 1":                  wards,
		"type(patient.wards) == list":                       wards,
		// Without the name in the text.
		"patient[field] == null || yes":        wards,
		"yes || patient['wa' + 'rds'] == null": "", // not read
		"patient['wa' + 'rds'] == null || yes": wards,
		"field in patient || yes":              wards,
		"true || 'wards' in patient":           wards,
		"false && 'pumps' in patient.bed":      pumps,
		// Further down, with a difference elsewhere, or of another size.
		"patient == {'id': 'p'} || yes":                                                               wards,
		"patient.outer == {'id': 'x', 'bed': {'id': 'b'}, 'a': 1, 'c': 2} || yes":                     hall,
		"{'id': 'x', 'bed': {'id': 'b'}, 'a': 1, 'c': 2} == patient.outer || yes":                     hall,
		"patient.outer != {'id': 'x'} || yes":                                                         hall,
		"{'a': 1, 'b': patient.outer.bed, 'c': 1} == {'a': 2, 'b': patient.outer.bed, 'c': 2} || yes": "", // different at once
		"{'a': 1, 'b': patient.outer.bed, 'c': 1} == {'a': 1, 'b': patient.outer.bed, 'c': 2} || yes": hall,
		"true || patient.visits[1].ward == 'w'":                                                       ward,
		"true || patient.visits[1u].ward == 'w' || patient.visits[1.0].ward":                          ward,
		"[patient].exists(p, p.wards == null) || yes":                                                 wards,
		"[patient].exists(p, !has(p.wards)) || yes":                                                   wards,
		"[patient].map(p, p.bed).exists(b, b.pumps == null) || yes":                                   pumps,
		"(yes ? patient : ward).wards == null || yes":                                                 wards,
		"patient.visits.exists(v, v.ward == 'x') || yes":                                              ward,
		"patient.visits.all(v, has(v.ward)) || yes":                                                   ward,
		"patient.visits[1].ward == 'w' || yes":                                                        ward,
		"patient.visits[list[0]].ward == 'w' || yes":                                                  ward,
		// Anything that depends on the whole object.
		"size(patient) == 9 || yes":                                       wards,
		"patient.exists(f, f == 'status') || yes":                         wards,
		"patient.all(f, patient[f] != 'x') || yes":                        wards,
		"patient.bed == patient.bed || yes":                               pumps,
		"patient.bed != ward || yes":                                      pumps,
		"patient.bed == {'id': 'b', 'status': 'FREE', 'pumps': 1} || yes": pumps,
		"{'id': 'b', 'status': 'FREE', 'pumps': 1} == patient.bed || yes": pumps,
		"{'id': 'b', 'status': 'FREE'} != patient.bed || yes":             pumps,
		"patient.bed in [ward, patient.bed] || yes":                       pumps,
		"[patient.bed] == [patient.bed] || yes":                           pumps,
	}
	for expression, path := range refused {
		want := "the value of " + path + " is not known"
		if path == "" {
			want = "yes"
		}
		if got := ask(t, expression, facts); got != want {
			t.Errorf("%s\n\tgave %s\n\twant %s", expression, got, want)
		}
	}
	// What is known beside it.
	for _, expression := range []string{
		// Calls that an object is not made for are errors, and do not read it.
		"[patient, 'abc'].exists(x, x.contains('a'))", "patient.contains('a') || true", "patient.matches('^a') || true", "'a'.startsWith(patient) || true", "'a' + patient == 'ab' || true", "patient + 1 == 2 || true",
		"patient != null", "patient.bed != null", "patient.bed == null || patient.bed.status == 'FREE'", "patient.status in ['ACTIVE']",
		"'status' in patient", "patient.visits.size() == 2", "patient.visits[0].ward == 'w'", "patient.visits.exists(v, v.id == 'v2')",
		"[patient].all(p, p.status == 'ACTIVE' && has(p.bed))", "type(patient) == map", "[patient, null].exists(p, p == null)",
	} {
		if got := ask(t, expression, facts); got != "yes" {
			t.Errorf("%s\n\tgave %s", expression, got)
		}
	}
}

func TestPaths(t *testing.T) {
	cases := map[string][][]string{
		"patient.bed.ward.id != ward.id":                 {{"patient", "bed", "ward", "id"}, {"ward", "id"}},
		`patient["bed"]["ward"].id == '1'`:               {{"patient", "bed", "ward", "id"}},
		`patient.bed["ward"] == patient.bed`:             {{"patient", "bed", "ward"}, {"patient", "bed"}},
		"has(patient.bed.ward)":                          {{"patient", "bed", "ward"}},
		"patient[field].id == '1'":                       {{"patient"}, {"field"}},
		"patient.visits[0].ward == 'w'":                  {{"patient", "visits", "0", "ward"}},
		"patient.visits[1u] == patient.visits[2.0]":      {{"patient", "visits", "1"}, {"patient", "visits", "2"}},
		"patient.visits[1.5] == patient.visits[list[0]]": {{"patient", "visits"}, {"list", "0"}},
		"[patient].exists(p, p.ward == yes)":             {{"patient"}, {"yes"}},
		"patient.visits.all(v, v.ward == ward.id)":       {{"patient", "visits"}, {"ward", "id"}},
		// A name of a macro hides the variable, inside it only.
		"list.exists(ward, ward.id == 1) && ward.name == ''": {{"list"}, {"ward", "name"}},
		"actor.hasRole(patient.status)":                      {{"actor"}, {"patient", "status"}},
		"{ward.id: patient.id}.size() == 1":                  {{"ward", "id"}, {"patient", "id"}},
		"yes ? patient.age > 1 : ward.beds > 1":              {{"yes"}, {"patient", "age"}, {"ward", "beds"}},
		"type(patient) == map":                               {{"patient"}},
		"'patient.bed.ward' == ''":                           {},
	}
	for expression, want := range cases {
		rule, err := compile(t, expression)
		if err != nil {
			t.Errorf("%s: %v", expression, err)
		} else if !reflect.DeepEqual(rule.Paths, want) {
			t.Errorf("%s\n\tgave %q\n\twant %q", expression, rule.Paths, want)
		}
	}
}

func TestNumbers(t *testing.T) {
	const n = `{"values": {"max": 9223372036854775807, "min": -9223372036854775808, "past": 9007199254740993,
		"one": 1, "whole": 1.0, "large": 1e21, "list": [9007199254740993], "inside": {"n": 9007199254740993}}}`
	compiler, _ := NewCompiler()
	for expression, want := range map[string]string{
		"max == 9223372036854775807 && min == -9223372036854775808": "yes",
		"past == 9007199254740993":                                  "yes",
		"past == 9007199254740992":                                  "no",
		"list[0] - 1 == inside.n - 1":                               "yes",
		"inside.n == 9007199254740992":                              "no",
		"type(one) == int":                                          "yes",
		"type(whole) == double":                                     "yes",
		"type(large) == double":                                     "yes",
		"one == whole":                                              "yes",
		"max + 1 > 0":                                               "integer overflow",
	} {
		rule, err := compiler.Compile(Source{Expression: expression, Variables: []string{"max", "min", "past", "one", "whole", "large", "list", "inside"}})
		if err != nil {
			t.Fatal(err)
		}
		read, err := ReadFacts([]byte(n))
		if err != nil {
			t.Fatal(err)
		}
		answer, err := rule.Evaluate(read)
		got := map[bool]string{true: "yes", false: "no"}[answer]
		if refused := want != "yes" && want != "no"; refused != (err != nil) || (!refused && got != want) || (refused && !strings.Contains(err.Error(), want)) {
			t.Errorf("%s gave %v, %v", expression, answer, err)
		}
	}
	for _, bad := range []string{`{"values": {"n": 9223372036854775808}}`, `{"values": {"n": 1e999}}`, `{"values": {"n": `, `[]`,
		`{"values": {"a": 1}, "unknown": [["a", "b"]]}`, `{"values": {"a": {}}, "unknown": [["a", "b", "c"]]}`, `{"values": {}, "unknown": [["a"]]}`,
		`{"values": {"a": []}, "unknown": [["a", "0", "c"]]}`, `{"values": {"a": [{}]}, "unknown": [["a", "x", "c"]]}`, `{"values": {"a": [{}, {}]}, "unknown": [["a", "01", "c"]]}`} {
		if _, err := ReadFacts([]byte(bad)); err == nil {
			t.Errorf("read %s", bad)
		}
	}
}

func TestRolesNotKnown(t *testing.T) {
	const input = `{"values": {"actor": {"id": "ann"}, "none": null}, "unknown": [["actor", "roles"]]}`
	for expression, want := range map[string]string{
		"actor.hasRole('nurse') || true": "the value of actor.roles is not known",
		"actor.hasRole(none) || true":    "yes", // an error before the roles are read
	} {
		if got := ask(t, expression, input); got != want {
			t.Errorf("%s\n\tgave %s", expression, got)
		}
	}
}

// CEL compares a whole number with a Float as two Floats, which are not exact above 2^53.
func TestInexactComparisons(t *testing.T) {
	const n = `{"values": {"n": 9007199254740993, "d": 9007199254740992.0, "minus": -9007199254740993, "low": -9007199254740992.0,
		"five": 5, "half": 0.5, "last": 9007199254740991, "object": {"n": 9007199254740993}}}`
	compiler, _ := NewCompiler()
	answer := func(expression string) string {
		rule, err := compiler.Compile(Source{Expression: expression, Variables: []string{"n", "d", "minus", "low", "five", "half", "last", "object"}})
		if err != nil {
			t.Fatal(err)
		}
		read, _ := ReadFacts([]byte(n))
		yes, err := rule.Evaluate(read)
		if err != nil {
			return err.Error()
		}
		return map[bool]string{true: "yes", false: "no"}[yes]
	}
	for _, expression := range []string{
		"n > d", "n >= d", "n < d", "n <= d", "n == d", "n != d", "d < n", "d == n", "minus < low", "low == minus", "n > 9007199254740992.0",
		"n in [d]", "d in [n]", "[n] == [d]", "{'a': [n]} == {'a': [d]}", "object.n == d", "object == {'n': d}", "[n, 1].exists(x, x == d)",
		"[1, n] == [1, d]", "{'a': 1, 'b': d} == {'a': 1, 'b': n}", "d in {n: 1}", "n == d || true", "true && n != d", "uint(n) == d",
	} {
		if got := answer(expression); got != inexact {
			t.Errorf("%s\n\tgave %s", expression, got)
		}
	}
	for _, expression := range []string{
		"n > half", "n != 0.5", "d > five", "d > last", "n > last", "d == d", "n in [n]", "minus < half", "low < five", "n - 1 == 9007199254740992", "five > half", "n > 1.5e3",
		// Each with its own kind.
		"[n, d] == [n, d]", "{'a': n, 'b': d} == {'a': n, 'b': d}", "object == object", "[n, d] != [d]", "dyn([n, d]) != null", "!(n in [])",
	} {
		if got := answer(expression); got != "yes" {
			t.Errorf("%s\n\tgave %s", expression, got)
		}
	}
}

func TestTooManySteps(t *testing.T) {
	numbers := strings.TrimSuffix(strings.Repeat("1,", 200), ",")
	roles := strings.TrimSuffix(strings.Repeat(`"x",`, 20000), ",")
	const steps = "too many steps"
	for _, c := range []struct{ expression, facts string }{
		{"size(text + text) == 600000", `{"values": {"text": "` + strings.Repeat("x", 300000) + `"}}`},
		{"[text].map(x, bytes(x)).exists(x, size(x) == 0) || [1, 2].all(n, string(bytes(text)) != '')", `{"values": {"text": "` + strings.Repeat("x", 300000) + `"}}`},
		{"[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].all(n, text.matches('^(x|y)*$'))", `{"values": {"text": "` + strings.Repeat("x", 30000) + `"}}`},
		{"size(bytes(text) + bytes(text)) == 600000", `{"values": {"text": "` + strings.Repeat("x", 300000) + `"}}`},
		{"list.all(a, list.all(b, list.all(c, list.all(d, a + b + c + d > 0))))", `{"values": {"list": [` + numbers + `]}}`},
		{"list.all(a, !actor.hasRole('nurse'))", `{"values": {"list": [` + numbers + `], "actor": {"roles": [` + roles + `]}}}`},
		// Lists that double each time.
		{"[" + strings.TrimSuffix(strings.Repeat("0,", 40), ",") + "].map(i, list + list + list + list).exists(l, (l + l + l + l).size() < 0)",
			`{"values": {"list": [` + strings.TrimSuffix(strings.Repeat(numbers+",", 20), ",") + `]}}`},
	} {
		for range 3 {
			if got := ask(t, c.expression, c.facts); !strings.Contains(got, steps) {
				t.Errorf("%s\n\tgave %s", c.expression, got)
			}
		}
	}
}

// A rule about a large object is not expensive in itself, but comparing two of them is.
func TestLargeObjects(t *testing.T) {
	large := `{"list": [` + strings.TrimSuffix(strings.Repeat(`{"a": [1, "x"]},`, 20000), ",") + `], "status": "OPEN"}`
	input := `{"values": {"patient": ` + large + `, "ward": ` + large + `}}`
	for expression, want := range map[string]string{
		"patient != null && null != patient && patient.list != null && patient != 'x'": "yes",
		"patient.status == 'OPEN' && 'status' in patient && has(patient.list)":         "yes",
		"patient.list[0] == ward.list[1]":                                              "yes",
		"patient in [null, 'x', 1]":                                                    "no",
		"patient == ward":                                                              "the rule takes too many steps",
		"patient in [ward]":                                                            "the rule takes too many steps",
		"patient.list == ward.list":                                                    "the rule takes too many steps",
		"[1, 2].all(n, patient.list.exists(p, p == ward.list[0].a))":                   "the rule takes too many steps",
	} {
		if got := ask(t, expression, input); got != want {
			t.Errorf("%s\n\tgave %s\n\twant %s", expression, got, want)
		}
	}
}

// Objects without a name in common are different at the first, but not free to compare.
func TestDifferentNames(t *testing.T) {
	object := func(prefix, more string) string {
		fields := []string{}
		for i := range 2000 {
			fields = append(fields, `"`+prefix+strconv.Itoa(i)+`": 1`)
		}
		return "{" + strings.Join(fields, ",") + more + "}"
	}
	input := `{"values": {"patient": ` + object("a", "") + `, "ward": ` + object("b", "") + `}}`
	if got := ask(t, "[0,1,2,3,4,5,6,7,8,9].all(i, [0,1,2,3,4,5,6,7,8,9].all(j, patient != ward))", input); got != "the rule takes too many steps" {
		t.Errorf("gave %s", got)
	}
	// Which of two reasons to refuse comes first does not change.
	big := "[" + strings.TrimSuffix(strings.Repeat("1,", 50000), ",") + "]"
	input = `{"values": {"patient": {"a": 1, "big": ` + big + `, "num": 9007199254740993}, "ward": {"a": 2, "big": ` + big + `, "num": 9007199254740992.0}}}`
	for range 20 {
		if got := ask(t, "patient == ward", input); got != "the rule takes too many steps" {
			t.Fatalf("gave %s", got)
		}
	}
}

// A list that holds itself twice, 25 times over, has few values and very many ways to them.
func TestSharedValues(t *testing.T) {
	expression := "[[1]]" + strings.Repeat(".map(x, [x, x])", 25) + ".exists(x, [1, x] == [2, x])"
	started := time.Now()
	if got := ask(t, expression, facts); got != "the rule takes too many steps" {
		t.Errorf("gave %s", got)
	}
	if took := time.Since(started); took > time.Second {
		t.Errorf("took %s", took)
	}
}

func TestKeysOfMaps(t *testing.T) {
	for expression, want := range map[string]string{
		"{patient: 1, ward: 2}.map(k, k.id)[0] == 'p'":                         "a key of type map",
		"{[1]: 1, [2]: 2}.map(k, k)[0][0] == 1":                                "a key of type list",
		"{patient.weight: 1}.size() == 1":                                      "a key of type double",
		"{none: 1}.size() == 1":                                                "a key of type null_type",
		"{type(1): 1}.size() == 1":                                             "a key of type type",
		"{'a': false, 'a': true}.a":                                            "the same key twice",
		"{patient.id: false, 'p': true}.p":                                     "the same key twice",
		"{1: true, 1u: true} == {1: true, 2u: true}":                           "the key 1 twice",
		"{list[0]: true, uint(list[0]): true}.size() == 2":                     "the key 1 twice",
		"{1: 'a', 2u: 'b', 'c': 'c', true: 'd'}.size() == 4 && {}.size() == 0": "yes",
	} {
		if got := ask(t, expression, facts); !strings.Contains(got, want) {
			t.Errorf("%s\n\tgave %s\n\twant %s", expression, got, want)
		}
	}
}

// Go orders the keys of a map differently each time.
func TestSameAnswerEachTime(t *testing.T) {
	for _, expression := range []string{
		"{'b': 2, 'a': 1, 'c': 3}.map(k, k) == ['a', 'b', 'c']",
		"{3: 'c', 1: 'a', 2: 'b'}.map(k, k) == [1, 2, 3]",
		"{'x': 1, 2: 1, true: 1}.map(k, k) == [true, 2, 'x']",
		"[1].map(n, {'b': n, 'a': n})[0].map(k, k)[0] == 'a'",
		"{'m': {'b': 1, 'a': 1}}.m.map(k, k)[0] == 'a'",
		"ward.map(k, k) == ['id', 'name'] && {'b': 1, 'a': 1} == {'a': 1, 'b': 1} && {'a': 1}.a == 1 && 'a' in {'a': 1} && size({'a': 1}) == 1",
		"type({'a': 1}) == map && has({'a': 1}.a) && !has({'a': 1}.b)",
	} {
		for range 50 {
			if got := ask(t, expression, facts); got != "yes" {
				t.Errorf("%s\n\tgave %s", expression, got)
				break
			}
		}
	}
}

// Names are walked in order, so a rule stops at the same step however Go orders a map.
func TestSameStepsEachTime(t *testing.T) {
	fields := make([]string, 0, 100)
	for i := range 100 {
		fields = append(fields, `"f`+strings.Repeat("x", i)+`": 1`)
	}
	rule, err := compile(t, "ward.map(f, f).exists(f, f == 'fxxx')")
	if err != nil {
		t.Fatal(err)
	}
	var first uint64
	for run := range 30 {
		read, _ := ReadFacts([]byte(`{"values": {"ward": {` + strings.Join(fields, ",") + `}}}`))
		_, details, err := rule.program.Eval(read.variables)
		if err != nil {
			t.Fatal(err)
		}
		if cost := *details.ActualCost(); run == 0 {
			first = cost
		} else if cost != first {
			t.Fatalf("took %d steps, and before that %d", cost, first)
		}
	}
}

func TestDurations(t *testing.T) {
	for text, want := range map[string]string{
		"P1D": "24h0m0s", "PT2H": "2h0m0s", "PT30M": "30m0s", "PT45S": "45s", "P1DT2H30M": "26h30m0s", "2h30m": "2h30m0s", "PT0S": "0s", "-1h": "-1h0m0s",
	} {
		if got, ok := durationOf(str(text)).Value().(interface{ String() string }); !ok || got.String() != want {
			t.Errorf("%s gave %v", text, got)
		}
	}
	for _, text := range []string{"", "P", "PT", "P1DT", "1D", "PT1D", "P1H", "PTH", "P1", "PT1.5H", "P1D1D", "PT1M1H", "P1DT1HT1M", "P106752D", "PT99999999999999999999H", "P1W", "P1M", "P1Y", "soon"} {
		if got := durationOf(str(text)); got.Type().TypeName() != "error" {
			t.Errorf("%q gave %v", text, got.Value())
		}
	}
}
