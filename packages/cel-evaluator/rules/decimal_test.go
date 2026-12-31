package rules

import (
	"strings"
	"testing"
)

// A number with a capital E is a Decimal: see facts.go.
const amounts = `{"values": {
	"patient": {"amount": 10.50E0, "same": 10.5E0, "tenth": 0.1E0, "large": 12345678901234567890123456789.123456789E0, "next": 12345678901234567890123456789.123456788E0,
		"debt": -3E0, "nothing": null, "whole": 10, "float": 10.5, "word": "10.50", "all": [1E0, 10.5E0]},
	"ward": {"amount": 10.5E0}, "none": null, "field": "", "yes": true, "no": false, "actor": {}, "now": "", "list": [], "text": "0.10"
}, "unknown": []}`

func TestDecimals(t *testing.T) {
	cases := []struct{ expression, want string }{
		{"patient.amount == patient.same", "yes"},
		{"patient.amount != patient.same", "no"},
		{"patient.amount == decimal('10.50')", "yes"},
		{"patient.amount == decimal('10.500000001')", "no"},
		{"patient.amount < decimal('10.500000001')", "yes"},
		// As it is written, and not the nearest number that a computer can count to.
		{"patient.tenth == 0.1", "yes"},
		{"patient.tenth <= 0.1 && patient.tenth >= 0.1", "yes"},
		{"patient.tenth < 0.10000001", "yes"},
		{"patient.amount > 10", "yes"},
		{"patient.amount < 11 && patient.amount >= patient.whole", "yes"},
		{"patient.amount == patient.float", "yes"},
		{"patient.debt < 0", "yes"},
		{"patient.large > patient.next", "yes"},
		{"patient.large == patient.next", "no"},
		{"patient.large > 1e28", "yes"},
		{"patient.large > 9007199254740993", "yes"},
		{"patient.amount in [10, 10.5]", "yes"},
		{"patient.amount in patient.all", "yes"},
		{"patient.amount in [10, 11]", "no"},
		{"patient.all == [decimal('1'), decimal('10.5')]", "yes"},
		{"patient.all.exists(a, a > 10)", "yes"},
		{"patient.nothing == null && patient.amount != null", "yes"},
		{"has(patient.amount) && !has(patient.nothing)", "yes"},
		{"decimal(text) == patient.tenth", "yes"},
		{"decimal('5') > 4", "yes"},
		// The other way round CEL would not ask the Decimal, and call them different.
		{"10.5 == patient.amount", "write the Decimal first"},
		{"patient.whole < patient.amount", "write the Decimal first"},
		{"10.5 in patient.all", "write the Decimal first"},
		{"[10.5] == [patient.amount]", "write the Decimal first"},
		{"patient.amount == patient.word", "a Decimal can only be compared with a number"},
		{"patient.word == patient.amount", "a Decimal can only be compared with a number"},
		{"patient.amount > patient.word", "a Decimal can only be compared with a number"},
		{"patient.amount > patient.nothing", "a Decimal can only be compared with a number"},
		{"decimal(field) == patient.amount", "not a Decimal"},
		{"patient.amount + patient.amount == patient.amount", "no such overload"},
		{"patient.amount * 2 == patient.amount", "no such overload"},
	}
	for _, c := range cases {
		if got := ask(t, c.expression, amounts); got != c.want && (c.want == "yes" || c.want == "no" || !strings.Contains(got, c.want)) {
			t.Errorf("%s\n\tgave %s\n\twant %s", c.expression, got, c.want)
		}
	}
	// CEL would round these before anybody can compare them.
	for _, text := range []string{"100000000.000000001", "-100000000.000000001", "0.10000000000000000001", "12345678901234567890.5"} {
		for _, rule := range []string{"patient.amount == " + text, "patient.amount in [1, " + text + "]", "text != 'Zoë 👩‍⚕️' && patient.all.exists(a, a > " + text + ")"} {
			if _, err := compile(t, rule); err == nil || !strings.Contains(err.Error(), "has more digits than a Float keeps") {
				t.Errorf("%s gave %v", rule, err)
			}
		}
	}
	for _, text := range []string{"0.1", "-0.10", "- 0.5", "1.0", "1e28", "1.5E-3", ".5", "100000000.00000001"} {
		if _, err := compile(t, "patient.amount > "+text); err != nil {
			t.Errorf("%s gave %v", text, err)
		}
	}
	for _, text := range []string{"", "x", "1e5", ".5", "1.", "+1", "1.1234567891", "123456789012345678901234567890", " 1", "01"} {
		if _, err := compile(t, "patient.amount == decimal('"+text+"')"); err == nil || !strings.Contains(err.Error(), "not a Decimal") {
			t.Errorf("decimal('%s') gave %v", text, err)
		}
	}
}
