package rules

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strconv"
	"strings"

	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
	"github.com/google/cel-go/common/types/traits"
)

// Facts are the values that one rule is asked about, once.
type Facts struct {
	variables map[string]any
	// Paths whose value is not known, joined with a NUL.
	unknown map[string]bool
	// The first of them that the rule has read.
	read string
}

// ReadFacts reads {"values": {...}, "unknown": [["patient", "wards"], ...]}. A number
// that ends in E0, with a capital letter, is a Decimal. Any other with a point or an
// exponent is a floating point number, and what is left a whole one.
func ReadFacts(input []byte) (*Facts, error) {
	decoder := json.NewDecoder(bytes.NewReader(input))
	decoder.UseNumber()
	var message struct {
		Values  map[string]any `json:"values"`
		Unknown [][]string     `json:"unknown"`
	}
	if err := decoder.Decode(&message); err != nil {
		return nil, fmt.Errorf("reading the values: %w", err)
	}
	facts := &Facts{variables: make(map[string]any, len(message.Values)), unknown: map[string]bool{}}
	for name, value := range message.Values {
		converted, err := facts.value(value)
		if err != nil {
			return nil, err
		}
		facts.variables[name] = converted
	}
	for _, path := range message.Unknown {
		if err := facts.hide(path); err != nil {
			return nil, err
		}
	}
	return facts, nil
}

func (f *Facts) noteRead(path string) {
	if f.read == "" {
		f.read = path
	}
}

// names says whether a path leads to, or through, something that is not known.
func (f *Facts) names(path []string) (string, bool) {
	if len(f.unknown) == 0 {
		return "", false
	}
	for end := 1; end <= len(path); end++ {
		if f.unknown[strings.Join(path[:end], "\x00")] {
			return strings.Join(path[:end], "."), true
		}
	}
	return "", false
}

// hide marks a field as not known. The object that has it must be there.
func (f *Facts) hide(path []string) error {
	lost := fmt.Errorf("there is no object that %q is a field of", strings.Join(path, "."))
	if len(path) < 2 {
		return lost
	}
	at, _ := f.variables[path[0]].(ref.Val)
	above := []*object{}
	for _, step := range path[1 : len(path)-1] {
		switch holder := at.(type) {
		case *object:
			above = append(above, holder)
			at = holder.fields[step]
		case traits.Lister:
			n, err := strconv.Atoi(step)
			if err != nil || strconv.Itoa(n) != step || n < 0 || types.Int(n) >= holder.Size().(types.Int) {
				return lost
			}
			at = holder.Get(types.Int(n))
		default:
			return lost
		}
	}
	holder, ok := at.(*object)
	if !ok {
		return lost
	}
	if holder.hidden == nil {
		holder.hidden = map[string]string{}
	}
	holder.hidden[path[len(path)-1]] = strings.Join(path, ".")
	for _, each := range append(above, holder) {
		if each.holds == "" {
			each.holds = strings.Join(path, ".")
		}
	}
	f.unknown[strings.Join(path, "\x00")] = true
	return nil
}

func (f *Facts) value(v any) (ref.Val, error) {
	switch v := v.(type) {
	case nil:
		return types.NullValue, nil
	case bool:
		return types.Bool(v), nil
	case string:
		return types.String(v), nil
	case json.Number:
		if text, ok := strings.CutSuffix(string(v), "E0"); ok {
			return readDecimal(text)
		}
		if strings.ContainsAny(string(v), ".eE") {
			number, err := v.Float64()
			return types.Double(number), err
		}
		number, err := v.Int64()
		return types.Int(number), err
	case []any:
		list := make([]ref.Val, len(v))
		for i, element := range v {
			var err error
			if list[i], err = f.value(element); err != nil {
				return nil, err
			}
		}
		return types.NewRefValList(types.DefaultTypeAdapter, list), nil
	case map[string]any:
		fields := make(map[string]ref.Val, len(v))
		for name, element := range v {
			var err error
			if fields[name], err = f.value(element); err != nil {
				return nil, err
			}
		}
		return newObject(f, fields), nil
	}
	return nil, fmt.Errorf("cannot read a %T", v)
}

// object is a map that notes when something is read that is not known. Whatever
// depends on all of its fields (its size, its names, whether it equals another)
// counts as reading them.
type object struct {
	traits.Mapper
	facts  *Facts
	fields map[string]ref.Val
	// By field: its path, for the message.
	hidden map[string]string
	// The first path that is not known in this object or further down.
	holds string
	// The names of the fields in order, once they have been asked for.
	sorted []string
}

func newObject(facts *Facts, fields map[string]ref.Val) *object {
	entries := make(map[string]any, len(fields))
	for name, value := range fields {
		entries[name] = value
	}
	return &object{Mapper: types.NewStringInterfaceMap(types.DefaultTypeAdapter, entries), facts: facts, fields: fields}
}

// reads notes that a field is read, and gives an error if its value is not known.
func (o *object) reads(name string) ref.Val {
	path, hidden := o.hidden[name]
	if !hidden {
		return nil
	}
	o.facts.noteRead(path)
	return asError("the value of %s is not known", path)
}

func (o *object) readsAll() ref.Val {
	if len(o.hidden) == 0 {
		return nil
	}
	names := make([]string, 0, len(o.hidden))
	for name := range o.hidden {
		names = append(names, name)
	}
	sort.Strings(names)
	return o.reads(names[0])
}

func (o *object) Find(key ref.Val) (ref.Val, bool) {
	if name, ok := key.(types.String); ok {
		if unknown := o.reads(string(name)); unknown != nil {
			return unknown, true
		}
	}
	return o.Mapper.Find(key)
}

func (o *object) Get(key ref.Val) ref.Val {
	if name, ok := key.(types.String); ok {
		if unknown := o.reads(string(name)); unknown != nil {
			return unknown
		}
	}
	return o.Mapper.Get(key)
}

func (o *object) Contains(key ref.Val) ref.Val {
	if name, ok := key.(types.String); ok {
		if unknown := o.reads(string(name)); unknown != nil {
			return unknown
		}
	}
	return o.Mapper.Contains(key)
}

func (o *object) Size() ref.Val {
	if unknown := o.readsAll(); unknown != nil {
		return unknown
	}
	return o.Mapper.Size()
}

func (o *object) Equal(other ref.Val) ref.Val {
	// Null, or a text: different, whatever the fields are.
	if _, ok := other.(traits.Mapper); !ok {
		return types.False
	}
	return equalInOrder(o, other)
}

// ConvertToNative would copy the fields that are there and say nothing of the others.
func (o *object) ConvertToNative(kind reflect.Type) (any, error) {
	if len(o.hidden) > 0 {
		o.readsAll()
		return nil, notKnown(o.facts.read)
	}
	return o.Mapper.ConvertToNative(kind)
}

// Iterator goes through the names in order, so that a rule always takes the same steps.
func (o *object) Iterator() traits.Iterator {
	o.readsAll()
	return o.names()
}

// names gives the names in order, without noting that they are read.
func (o *object) names() traits.Iterator {
	if o.sorted == nil {
		o.sorted = make([]string, 0, len(o.fields))
		for name := range o.fields {
			o.sorted = append(o.sorted, name)
		}
		sort.Strings(o.sorted)
	}
	return types.NewStringList(types.DefaultTypeAdapter, o.sorted).Iterator()
}
