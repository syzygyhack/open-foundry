package rules

import (
	"fmt"
	"math"
	"sort"
	"time"
	// Hours in a named time zone. There are no files to read them from.
	_ "time/tzdata"

	"github.com/google/cel-go/cel"
	"github.com/google/cel-go/common/ast"
	"github.com/google/cel-go/common/env"
	"github.com/google/cel-go/common/operators"
	"github.com/google/cel-go/common/overloads"
	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
	"github.com/google/cel-go/common/types/traits"
	"github.com/google/cel-go/interpreter"
)

// The standard library of CEL with five things of our own: `has(x)`, which is also
// false for null, `duration`, which reads ISO 8601, `timestamp`, which has milliseconds,
// `decimal`, and `actor.hasRole`.
func newEnvironment() (*cel.Env, error) {
	return cel.NewCustomEnv(
		cel.StdLib(cel.StdLibSubset(&env.LibrarySubset{
			ExcludeMacros:    []string{"has"},
			ExcludeFunctions: []*env.Function{env.NewFunction("duration"), env.NewFunction("timestamp")},
		})),
		// `weight > 0`: a Float and a whole number.
		cel.CrossTypeNumericComparisons(true),
		cel.ASTValidators(cel.ValidateRegexLiterals(), cel.ValidateTimestampLiterals()),
		cel.Macros(cel.GlobalMacro("has", 1, expandHas)),
		cel.Function("duration", cel.Overload("string_to_duration", []*cel.Type{cel.StringType}, cel.DurationType, cel.UnaryBinding(durationOf))),
		// Without a type, since CEL knows of no comparison with a type that is not its own.
		cel.Function("decimal", cel.Overload("string_to_decimal", []*cel.Type{cel.StringType}, cel.DynType, cel.UnaryBinding(decimalOf))),
		cel.Function("timestamp",
			cel.Overload("string_to_timestamp", []*cel.Type{cel.StringType}, cel.TimestampType, cel.UnaryBinding(timestampOf)),
			cel.Overload("timestamp_to_timestamp", []*cel.Type{cel.TimestampType}, cel.TimestampType, cel.UnaryBinding(func(t ref.Val) ref.Val { return t }))),
		cel.Function("hasRole", cel.MemberOverload("dyn_hasRole_string", []*cel.Type{cel.DynType, cel.StringType}, cel.BoolType, cel.BinaryBinding(hasRole))),
	)
}

// orderMaps makes the maps that a rule writes give their keys in order. Go's own order
// changes each time, and so would the answer to {'a': 1, 'b': 2}.map(k, k)[0] == 'a'.
func orderMaps(node interpreter.InterpretableV2) (interpreter.InterpretableV2, error) {
	if maker, ok := node.(interpreter.InterpretableConstructor); ok && maker.Type() == types.MapType {
		return orderedMaker{maker}, nil
	}
	return node, nil
}

type orderedMaker struct {
	interpreter.InterpretableConstructor
}

func (m orderedMaker) Exec(frame *interpreter.ExecutionFrame) ref.Val {
	made := m.InterpretableConstructor.Exec(frame)
	fields, ok := made.(traits.Mapper)
	if !ok {
		return made
	}
	if int(sizeOf(fields)) < len(m.InitVals())/2 {
		return asError("a map has the same key twice")
	}
	numbers := map[string]bool{}
	for it := fields.Iterator(); it.HasNext() == types.True; {
		switch key := it.Next().(type) {
		case types.String, types.Bool:
		case types.Int, types.Uint:
			// For CEL 1 and 1u are the same key, but its library keeps both.
			number := fmt.Sprint(key.Value())
			if numbers[number] {
				return asError("a map has the key %s twice", number)
			}
			numbers[number] = true
		default:
			// As CEL specifies. Its library takes anything, and lists or objects have no order.
			return asError("a map cannot have a key of type %s", key.Type().TypeName())
		}
	}
	return orderedMap{fields}
}

func (m orderedMaker) Eval(activation interpreter.Activation) ref.Val {
	return m.Exec(interpreter.AsFrame(activation))
}

type orderedMap struct{ traits.Mapper }

func (m orderedMap) Equal(other ref.Val) ref.Val {
	return equalInOrder(m, other)
}

// equalInOrder compares two maps by the keys of the first in their order, so that a rule
// always comes to the same difference first, and reads the same values before it.
func equalInOrder(a traits.Mapper, b ref.Val) ref.Val {
	for _, side := range []ref.Val{a, b} {
		if o, ok := side.(*object); ok && o.holds != "" {
			o.facts.noteRead(o.holds)
			return asError("the value of %s is not known", o.holds)
		}
	}
	other, ok := b.(traits.Mapper)
	if !ok || sizeOf(a) != sizeOf(other) {
		return types.False
	}
	for it := a.Iterator(); it.HasNext() == types.True; {
		key := it.Next()
		left, _ := a.Find(key)
		right, found := other.Find(key)
		if !found {
			return types.False
		}
		if same := types.Equal(left, right); same != types.True {
			return same
		}
	}
	return types.True
}

func (m orderedMap) Iterator() traits.Iterator {
	keys := []ref.Val{}
	for it := m.Mapper.Iterator(); it.HasNext() == types.True; {
		keys = append(keys, it.Next())
	}
	// By type first, as only keys of one kind can be compared.
	sort.Slice(keys, func(i, j int) bool {
		if a, b := keys[i].Type().TypeName(), keys[j].Type().TypeName(); a != b {
			return a < b
		}
		if key, ok := keys[i].(traits.Comparer); ok {
			return key.Compare(keys[j]) == types.IntNegOne
		}
		return false
	})
	return types.NewRefValList(types.DefaultTypeAdapter, keys).Iterator()
}

// has(a.b) becomes has(a.b) && a.b != null: a field without a value is stored as null.
func expandHas(factory cel.MacroExprFactory, _ ast.Expr, args []ast.Expr) (ast.Expr, *cel.Error) {
	if args[0].Kind() != ast.SelectKind {
		return nil, factory.NewError(args[0].ID(), "has() needs a field, such as has(patient.ward)")
	}
	field := args[0].AsSelect()
	return factory.NewCall(operators.LogicalAnd,
		factory.NewPresenceTest(factory.Copy(field.Operand()), field.FieldName()),
		// Without a type, since CEL refuses to compare a number that it knows to be one with null.
		factory.NewCall(operators.NotEquals, factory.NewCall(overloads.TypeConvertDyn, args[0]), factory.NewLiteral(types.NullValue)),
	), nil
}

func hasRole(actor, role ref.Val) ref.Val {
	roles, ok := rolesOf(actor, traits.Mapper.Find)
	if !ok {
		return asError("hasRole cannot be answered: the roles of the actor were not given")
	}
	return roles.Contains(role)
}

// rolesOf looks the roles up with `find`, which may note that they are read, or not.
func rolesOf(actor ref.Val, find func(traits.Mapper, ref.Val) (ref.Val, bool)) (traits.Lister, bool) {
	fields, ok := actor.(traits.Mapper)
	if !ok {
		return nil, false
	}
	value, found := find(fields, types.String("roles"))
	if !found {
		return nil, false
	}
	roles, ok := value.(traits.Lister)
	return roles, ok
}

// costs counts the work of every call. The library's own way counts one step for a value
// whose type it does not know beforehand, and asks an object for its size, which counts
// as reading it.
type costs struct{}

func (costs) CallCost(function, _ string, args []ref.Val, _ ref.Val) *uint64 {
	cost := uint64(1)
	switch function {
	case "hasRole":
		if roles, ok := rolesOf(args[0], fieldOf); ok {
			cost += sizeOf(roles)
		}
	case operators.Equals, operators.NotEquals, operators.In,
		operators.Less, operators.LessEquals, operators.Greater, operators.GreaterEquals:
		cost += compared(function, args[0], args[1])
	case overloads.Matches:
		// Each character of the text is held against the whole pattern.
		cost += lengthOf(args[0]) / 10 * (1 + lengthOf(args[1])/4)
	default:
		for _, arg := range args {
			cost += lengthOf(arg) / 10
			// Lists are joined without a copy, so this is what reading the result may cost.
			if list, ok := arg.(traits.Lister); ok && function == operators.Add {
				cost += sizeOf(list)
			}
		}
	}
	return &cost
}

// lengthOf gives the length of a text or of bytes.
func lengthOf(value ref.Val) uint64 {
	switch value := value.(type) {
	case types.String:
		return uint64(len(value))
	case types.Bytes:
		return uint64(len(value))
	}
	return 0
}

// exactInFloat is how far a floating point number can count without gaps.
const exactInFloat = 1 << 53

const inexact = "a whole number and a Float above 2^53 cannot be compared exactly"

// compared gives the number of values that a comparison may look at, up to what no rule
// is allowed. It stops a rule that compares a whole number with a floating point number
// where both are so large that CEL, which turns the first into the second, may be wrong.
func compared(function string, a, b ref.Val) uint64 {
	c := comparison{}
	if function != operators.In {
		c.pair(a, b)
		return c.count
	}
	if _, ok := b.(*object); ok {
		return 1
	}
	// The elements of a list, or the keys of a map.
	if values, ok := b.(traits.Iterable); ok {
		for it := values.Iterator(); it.HasNext() == types.True && c.count <= MaxSteps; {
			c.pair(a, it.Next())
		}
	}
	return c.count
}

type comparison struct{ count uint64 }

// pair looks at what CEL looks at to compare two values, and at what comes after the
// first difference as well.
func (c *comparison) pair(a, b ref.Val) {
	if c.count++; c.count > MaxSteps {
		return
	}
	if problem := mixed(a, b); problem != "" {
		panic(problem)
	}
	switch a := a.(type) {
	case traits.Mapper:
		if b, ok := b.(traits.Mapper); ok {
			c.maps(a, b)
		}
	case traits.Lister:
		b, ok := b.(traits.Lister)
		if !ok || a.Size() != b.Size() {
			return
		}
		for left, right := a.Iterator(), b.Iterator(); left.HasNext() == types.True && c.count <= MaxSteps; {
			c.pair(left.Next(), right.Next())
		}
	case types.String, types.Bytes:
		c.count += min(lengthOf(a), lengthOf(b)) / 100
	default:
		if (isLargeWhole(a) && isLargeFloat(b)) || (isLargeFloat(a) && isLargeWhole(b)) {
			panic(inexact)
		}
	}
}

// refusals are the reasons for which a comparison is stopped before CEL makes it.
var refusals = []string{inexact, decimalFirst, onlyNumbers}

func (c *comparison) maps(a, b traits.Mapper) {
	if sizeOf(a) != sizeOf(b) {
		return
	}
	for it := keysOf(a); it.HasNext() == types.True && c.count <= MaxSteps; {
		key := it.Next()
		c.count++
		if right, ok := fieldOf(b, key); ok {
			left, _ := fieldOf(a, key)
			c.pair(left, right)
		}
	}
}

// keysOf and fieldOf look into an object without noting that it is read: the rule may
// not have.
func keysOf(value traits.Mapper) traits.Iterator {
	if o, ok := value.(*object); ok {
		return o.names()
	}
	return value.Iterator()
}

func fieldOf(value traits.Mapper, key ref.Val) (ref.Val, bool) {
	if o, ok := value.(*object); ok {
		return o.Mapper.Find(key)
	}
	return value.Find(key)
}

func isLargeWhole(value ref.Val) bool {
	switch value := value.(type) {
	case types.Int:
		return value >= exactInFloat || value <= -exactInFloat
	case types.Uint:
		return value >= exactInFloat
	}
	return false
}

func isLargeFloat(value ref.Val) bool {
	number, ok := value.(types.Double)
	return ok && math.Abs(float64(number)) >= exactInFloat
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

// timestampOf reads a time to the millisecond. The gateway reads stored times no further,
// so the same time would come after itself.
func timestampOf(text ref.Val) ref.Val {
	value := text.(types.String).ConvertToType(types.TimestampType)
	if t, ok := value.(types.Timestamp); ok {
		return types.Timestamp{Time: t.Truncate(time.Millisecond)}
	}
	return value
}

// durationOf reads P[n]DT[n]H[n]M[n]S. What Go calls a duration, such as 1us, is finer
// than the times that it is compared with.
func durationOf(text ref.Val) ref.Val {
	written := string(text.(types.String))
	d, err := parseDuration(written)
	if err != nil {
		return asError("not a duration: %q", written)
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
