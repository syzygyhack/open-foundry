// Package rules evaluates the rules of a domain pack: preconditions, conditions and
// constraints, written in CEL. Each answers yes or no, or says why it cannot.
//
// It is compiled to WebAssembly and runs inside the gateway (see ../wasm and ../src).
package rules

import (
	"errors"
	"fmt"
	"runtime/debug"
	"sort"
	"strings"

	"github.com/google/cel-go/cel"
	"github.com/google/cel-go/common/ast"
	"github.com/google/cel-go/common/operators"
	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
)

// MaxSteps is how much work CEL may count for one rule. Shipped rules take fewer than 50.
const MaxSteps = 50_000

// Source is a rule as it is written, with the names that exist where it stands.
type Source struct {
	Expression string   `json:"expression"`
	Variables  []string `json:"variables"`
}

// Rule is a rule that can be evaluated.
type Rule struct {
	program cel.Program
	// Paths that the text names, such as ["patient", "currentWard", "id"], each once.
	Paths [][]string
}

// Compiler compiles rules. The environments are kept, since most rules share theirs.
type Compiler struct {
	base *cel.Env
	envs map[string]*cel.Env
}

func NewCompiler() (*Compiler, error) {
	base, err := newEnvironment()
	if err != nil {
		return nil, err
	}
	return &Compiler{base: base, envs: map[string]*cel.Env{}}, nil
}

// Compile refuses a rule that has a mistake, or that can never answer yes or no.
func (c *Compiler) Compile(source Source) (*Rule, error) {
	names := append([]string(nil), source.Variables...)
	sort.Strings(names)
	key := strings.Join(names, " ")
	env := c.envs[key]
	if env == nil {
		options := make([]cel.EnvOption, len(names))
		for i, name := range names {
			options[i] = cel.Variable(name, cel.DynType)
		}
		var err error
		if env, err = c.base.Extend(options...); err != nil {
			return nil, err
		}
		c.envs[key] = env
	}
	checked, issues := env.Compile(source.Expression)
	if issues.Err() != nil {
		return nil, issues.Err()
	}
	if kind := checked.OutputType(); !kind.IsExactType(cel.BoolType) && !kind.IsExactType(cel.DynType) {
		return nil, fmt.Errorf("a rule answers yes or no, and this gives a %s", kind)
	}
	program, err := env.Program(checked, cel.CostLimit(MaxSteps), cel.CostTracking(costs{}))
	if err != nil {
		return nil, err
	}
	return &Rule{program: program, Paths: pathsIn(checked.NativeRep().Expr(), names)}, nil
}

// Evaluate answers the rule for these facts.
func (r *Rule) Evaluate(facts *Facts) (answer bool, err error) {
	defer func() {
		if problem := recover(); problem != nil {
			answer, err = false, fmt.Errorf("the rule failed: %v\n%s", problem, debug.Stack())
		}
		// Before anything else: in CEL, `error || true` is true.
		if facts.read != "" {
			answer, err = false, notKnown(facts.read)
		}
	}()
	for _, path := range r.Paths {
		if name, unknown := facts.names(path); unknown {
			return false, notKnown(name)
		}
	}
	value, _, err := r.program.Eval(facts.variables)
	if err != nil {
		if strings.Contains(err.Error(), inexact) {
			return false, errors.New(inexact)
		}
		if strings.Contains(err.Error(), "cost limit exceeded") {
			return false, fmt.Errorf("the rule takes too many steps")
		}
		return false, err
	}
	if yes, ok := value.(types.Bool); ok {
		return bool(yes), nil
	}
	return false, fmt.Errorf("a rule answers yes or no, and this gave a %s", value.Type().TypeName())
}

func notKnown(name string) error {
	return fmt.Errorf("the value of %s is not known", name)
}

// pathsIn lists the paths that an expression names, from the variables on. An index
// with a fixed name counts as a field. One that depends on a value ends the path.
func pathsIn(root ast.Expr, variables []string) [][]string {
	declared := map[string]bool{}
	for _, name := range variables {
		declared[name] = true
	}
	paths := [][]string{}
	seen := map[string]bool{}
	// Variables of the macros around an expression hide those of the rule.
	var walk func(e ast.Expr, bound map[string]bool)
	var path func(e ast.Expr, bound map[string]bool) []string
	path = func(e ast.Expr, bound map[string]bool) []string {
		switch e.Kind() {
		case ast.IdentKind:
			if name := e.AsIdent(); declared[name] && !bound[name] {
				return []string{name}
			}
		case ast.SelectKind:
			if start := path(e.AsSelect().Operand(), bound); start != nil {
				return append(start, e.AsSelect().FieldName())
			}
		case ast.CallKind:
			call := e.AsCall()
			if call.FunctionName() == operators.Index && call.Args()[1].Kind() == ast.LiteralKind {
				if name, ok := call.Args()[1].AsLiteral().(types.String); ok {
					if start := path(call.Args()[0], bound); start != nil {
						return append(start, string(name))
					}
				}
			}
		}
		return nil
	}
	walk = func(e ast.Expr, bound map[string]bool) {
		if found := path(e, bound); found != nil {
			if key := strings.Join(found, "\x00"); !seen[key] {
				seen[key] = true
				paths = append(paths, found)
			}
			return
		}
		switch e.Kind() {
		case ast.SelectKind:
			walk(e.AsSelect().Operand(), bound)
		case ast.CallKind:
			if e.AsCall().IsMemberFunction() {
				walk(e.AsCall().Target(), bound)
			}
			for _, arg := range e.AsCall().Args() {
				walk(arg, bound)
			}
		case ast.ListKind:
			for _, element := range e.AsList().Elements() {
				walk(element, bound)
			}
		case ast.MapKind:
			for _, entry := range e.AsMap().Entries() {
				walk(entry.AsMapEntry().Key(), bound)
				walk(entry.AsMapEntry().Value(), bound)
			}
		case ast.ComprehensionKind:
			c := e.AsComprehension()
			walk(c.IterRange(), bound)
			walk(c.AccuInit(), bound)
			inner := map[string]bool{c.IterVar(): true, c.IterVar2(): true, c.AccuVar(): true}
			for name := range bound {
				inner[name] = true
			}
			walk(c.LoopCondition(), inner)
			walk(c.LoopStep(), inner)
			walk(c.Result(), inner)
		}
	}
	walk(root, map[string]bool{})
	return paths
}

// asError makes an error that a rule can only pass on.
func asError(format string, args ...any) ref.Val {
	return types.NewErr(format, args...)
}
