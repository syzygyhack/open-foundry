package rules

import (
	"fmt"
	"math"
	"time"
	// Hours in a named time zone. There are no files to read them from.
	_ "time/tzdata"

	"github.com/google/cel-go/cel"
	"github.com/google/cel-go/common/ast"
	"github.com/google/cel-go/common/env"
	"github.com/google/cel-go/common/operators"
	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
	"github.com/google/cel-go/common/types/traits"
)

// The standard library of CEL with three things of our own: `has(x)`, which is also
// false for null, `duration`, which reads ISO 8601, and `actor.hasRole`.
func newEnvironment() (*cel.Env, error) {
	return cel.NewCustomEnv(
		cel.StdLib(cel.StdLibSubset(&env.LibrarySubset{
			ExcludeMacros:    []string{"has"},
			ExcludeFunctions: []*env.Function{env.NewFunction("duration")},
		})),
		// `unitCost > 0`: a Float and a whole number.
		cel.CrossTypeNumericComparisons(true),
		cel.ASTValidators(cel.ValidateRegexLiterals(), cel.ValidateTimestampLiterals()),
		cel.Macros(cel.GlobalMacro("has", 1, expandHas)),
		cel.Function("duration", cel.Overload("string_to_duration", []*cel.Type{cel.StringType}, cel.DurationType, cel.UnaryBinding(durationOf))),
		cel.Function("hasRole", cel.MemberOverload("dyn_hasRole_string", []*cel.Type{cel.DynType, cel.StringType}, cel.BoolType, cel.BinaryBinding(hasRole))),
	)
}

// has(a.b) becomes has(a.b) && a.b != null: a field without a value is stored as null.
func expandHas(factory cel.MacroExprFactory, _ ast.Expr, args []ast.Expr) (ast.Expr, *cel.Error) {
	if args[0].Kind() != ast.SelectKind {
		return nil, factory.NewError(args[0].ID(), "has() needs a field, such as has(patient.ward)")
	}
	field := args[0].AsSelect()
	return factory.NewCall(operators.LogicalAnd,
		factory.NewPresenceTest(factory.Copy(field.Operand()), field.FieldName()),
		factory.NewCall(operators.NotEquals, args[0], factory.NewLiteral(types.NullValue)),
	), nil
}

func hasRole(actor, role ref.Val) ref.Val {
	roles, ok := rolesOf(actor)
	if !ok {
		return asError("hasRole cannot be answered: the roles of the actor were not given")
	}
	return roles.Contains(role)
}

func rolesOf(actor ref.Val) (traits.Lister, bool) {
	fields, ok := actor.(traits.Mapper)
	if !ok {
		return nil, false
	}
	value, found := fields.Find(types.String("roles"))
	if !found {
		return nil, false
	}
	roles, ok := value.(traits.Lister)
	return roles, ok
}

// costs counts the work of what CEL would count wrongly: our own functions as one step,
// and a comparison by asking an object for its size, which counts as reading it.
type costs struct{}

func (costs) CallCost(function, _ string, args []ref.Val, _ ref.Val) *uint64 {
	cost := uint64(1)
	switch function {
	case "hasRole":
		if roles, ok := rolesOf(args[0]); ok {
			cost += sizeOf(roles)
		}
	case operators.Equals, operators.NotEquals, operators.In,
		operators.Less, operators.LessEquals, operators.Greater, operators.GreaterEquals:
		cost += compared(function, args[0], args[1])
	case operators.Add:
		// CEL joins lists without copying them, and counts one step however long they are.
		if _, ok := args[0].(traits.Lister); !ok {
			return nil
		}
		cost += sizeOf(args[0]) + sizeOf(args[1])
	default:
		return nil
	}
	return &cost
}

// exactInFloat is how far a floating point number can count without gaps.
const exactInFloat = 1 << 53

const inexact = "a whole number and a Float above 2^53 cannot be compared exactly"

// compared gives the number of values that a comparison may look at. It stops a rule
// that compares a whole number with a floating point number where both are so large
// that CEL, which turns the first into the second, may be wrong.
func compared(function string, a, b ref.Val) uint64 {
	if function != operators.In {
		return comparedPair(a, b)
	}
	if _, ok := b.(*object); ok {
		return 1
	}
	// The elements of a list, or the keys of a map.
	count := uint64(0)
	if values, ok := b.(traits.Iterable); ok {
		for it := values.Iterator(); it.HasNext() == types.True; {
			count += comparedPair(a, it.Next())
		}
	}
	return count
}

func comparedPair(a, b ref.Val) uint64 {
	// A list or a map differs from a text or null without a look inside.
	if isContainer(a) != isContainer(b) {
		return 1
	}
	var left, right contents
	left.add(a)
	right.add(b)
	if (left.largeWhole && right.largeFloat) || (left.largeFloat && right.largeWhole) {
		panic(inexact)
	}
	return left.count + right.count
}

func isContainer(value ref.Val) bool {
	switch value.(type) {
	case traits.Mapper, traits.Lister:
		return true
	}
	return false
}

// contents is what is in a value, at any depth.
type contents struct {
	count                  uint64
	largeWhole, largeFloat bool
}

func (c *contents) add(value ref.Val) {
	c.count++
	switch value := value.(type) {
	case types.Int:
		c.largeWhole = c.largeWhole || value >= exactInFloat || value <= -exactInFloat
	case types.Uint:
		c.largeWhole = c.largeWhole || value >= exactInFloat
	case types.Double:
		c.largeFloat = c.largeFloat || math.Abs(float64(value)) >= exactInFloat
	case types.String:
		c.count += uint64(len(value) / 100)
	case *object:
		for _, field := range value.fields {
			c.add(field)
		}
	case traits.Mapper:
		for it := value.Iterator(); it.HasNext() == types.True; {
			key := it.Next()
			c.add(key)
			c.add(value.Get(key))
		}
	case traits.Lister:
		for it := value.Iterator(); it.HasNext() == types.True; {
			c.add(it.Next())
		}
	}
}

func sizeOf(value ref.Val) uint64 {
	switch value := value.(type) {
	case *object:
		return uint64(len(value.fields))
	case traits.Sizer:
		if size, ok := value.Size().(types.Int); ok {
			return uint64(size)
		}
	}
	return 0
}

// durationOf reads P[n]DT[n]H[n]M[n]S, and what Go calls a duration, such as 2h30m.
func durationOf(text ref.Val) ref.Val {
	written := string(text.(types.String))
	d, err := parseDuration(written)
	if err != nil {
		if d, err = time.ParseDuration(written); err != nil {
			return asError("not a duration: %q", written)
		}
	}
	return types.Duration{Duration: d}
}

func parseDuration(s string) (time.Duration, error) {
	units := []struct {
		letter byte
		length time.Duration
		inTime bool
	}{{'D', 24 * time.Hour, false}, {'H', time.Hour, true}, {'M', time.Minute, true}, {'S', time.Second, true}}
	bad := fmt.Errorf("not an ISO 8601 duration: %q", s)
	if len(s) < 3 || s[0] != 'P' {
		return 0, bad
	}
	total := time.Duration(0)
	inTime, next := false, 0
	for rest := s[1:]; rest != ""; {
		if rest[0] == 'T' {
			if inTime || len(rest) == 1 {
				return 0, bad
			}
			inTime, rest = true, rest[1:]
		}
		n, digits := int64(0), 0
		for ; digits < len(rest) && rest[digits] >= '0' && rest[digits] <= '9'; digits++ {
			if n > math.MaxInt64/10-1 {
				return 0, bad
			}
			n = n*10 + int64(rest[digits]-'0')
		}
		if digits == 0 || digits == len(rest) {
			return 0, bad
		}
		// Each unit once, the larger first.
		for next < len(units) && (units[next].letter != rest[digits] || units[next].inTime != inTime) {
			next++
		}
		if next == len(units) {
			return 0, bad
		}
		length := units[next].length
		if n > (math.MaxInt64-int64(total))/int64(length) {
			return 0, bad
		}
		total += time.Duration(n) * length
		next++
		rest = rest[digits+1:]
	}
	return total, nil
}
