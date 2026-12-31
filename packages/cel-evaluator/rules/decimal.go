package rules

import (
	"fmt"
	"math"
	"math/big"
	"reflect"
	"regexp"
	"strconv"

	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
	"github.com/google/cel-go/common/types/traits"
)

// decimal is an exact number, for money. It can be compared, with others and with the
// numbers of CEL, and nothing else yet.
type decimal struct{ value *big.Rat }

var decimalType = types.NewOpaqueType("decimal").WithTraits(traits.ComparerType)

const (
	decimalFirst = "write the Decimal first in a comparison with a number, such as amount > 10"
	onlyNumbers  = "a Decimal can only be compared with a number or another Decimal; write decimal('10.50')"
)

// As the gateway takes it: 29 digits, and 9 after the point.
var decimalForm = regexp.MustCompile(`^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,9})?$`)

func readDecimal(text string) (decimal, error) {
	if !decimalForm.MatchString(text) {
		return decimal{}, fmt.Errorf("not a Decimal: %q", text)
	}
	value, _ := new(big.Rat).SetString(text)
	return decimal{value}, nil
}

func decimalOf(text ref.Val) ref.Val {
	value, err := readDecimal(string(text.(types.String)))
	if err != nil {
		return asError("%s", err)
	}
	return value
}

// exactly gives a number as it is written: 0.1 is a tenth, and not the nearest number of
// 64 bits.
func exactly(value ref.Val) (*big.Rat, bool) {
	switch value := value.(type) {
	case decimal:
		return value.value, true
	case types.Int:
		return new(big.Rat).SetInt64(int64(value)), true
	case types.Uint:
		return new(big.Rat).SetUint64(uint64(value)), true
	case types.Double:
		if number := float64(value); !math.IsNaN(number) && !math.IsInf(number, 0) {
			return new(big.Rat).SetString(strconv.FormatFloat(number, 'g', -1, 64))
		}
	}
	return nil, false
}

func (d decimal) Compare(other ref.Val) ref.Val {
	value, ok := exactly(other)
	if !ok {
		return asError(onlyNumbers)
	}
	return types.Int(d.value.Cmp(value))
}

func (d decimal) Equal(other ref.Val) ref.Val {
	value, ok := exactly(other)
	if !ok {
		return asError(onlyNumbers)
	}
	return types.Bool(d.value.Cmp(value) == 0)
}

func (d decimal) ConvertToNative(kind reflect.Type) (any, error) {
	return nil, fmt.Errorf("a Decimal cannot be made a %v", kind)
}

func (d decimal) ConvertToType(kind ref.Type) ref.Val {
	if kind == types.TypeType {
		return decimalType
	}
	return asError("a Decimal cannot be made a %s", kind.TypeName())
}

func (d decimal) Type() ref.Type { return decimalType }
func (d decimal) Value() any     { return d.value }

// mixed says what is wrong with a comparison of a Decimal, which CEL would not notice:
// it asks the value on the left, and for a text or a number of its own the answer is no.
func mixed(a, b ref.Val) string {
	_, first := a.(decimal)
	_, second := b.(decimal)
	if first == second || a == types.NullValue || b == types.NullValue {
		return ""
	}
	other := a
	if first {
		other = b
	}
	if _, number := exactly(other); !number {
		return onlyNumbers
	}
	if second {
		return decimalFirst
	}
	return ""
}
