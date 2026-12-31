package rules

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/cel-go/common/ast"
	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
)

// wrongConstant finds a call that fails whenever the rule runs, since the text that it
// is given is written in the rule: duration('P2H'), decimal('x'), getHours('BST'). It makes
// the call, so that it cannot come to another answer than the rule.
func wrongConstant(root ast.Expr) error {
	for _, e := range ast.MatchDescendants(ast.NavigateExpr(ast.NewAST(root, nil), root), ast.KindMatcher(ast.CallKind)) {
		call := e.AsCall()
		if len(call.Args()) != 1 || call.Args()[0].Kind() != ast.LiteralKind {
			continue
		}
		text, ok := call.Args()[0].AsLiteral().(types.String)
		if !ok {
			continue
		}
		var result ref.Val
		switch name := call.FunctionName(); {
		case call.IsMemberFunction() && calendar[name]:
			result = types.Timestamp{Time: time.Unix(0, 0).UTC()}.Receive(name, "", []ref.Val{text})
		case call.IsMemberFunction():
			continue
		case name == "duration":
			result = durationOf(text)
		case name == "decimal":
			result = decimalOf(text)
		case name == "int":
			result = text.ConvertToType(types.IntType)
		case name == "double":
			result = text.ConvertToType(types.DoubleType)
		default:
			continue
		}
		if err, failed := result.(*types.Err); failed {
			return err
		}
	}
	return nil
}

var calendar = map[string]bool{
	"getFullYear": true, "getMonth": true, "getDate": true, "getDayOfMonth": true, "getDayOfWeek": true, "getDayOfYear": true,
	"getHours": true, "getMinutes": true, "getSeconds": true, "getMilliseconds": true,
}

var (
	written = regexp.MustCompile(`^(-\s*)?[0-9]*\.?[0-9]*([eE][+-]?[0-9]+)?`)
	// What is not a digit of the number itself.
	between = regexp.MustCompile(`[eE].*$|[^0-9]`)
)

// roundedConstant finds a number that has more digits than CEL keeps. It would compare
// another one, and nobody could tell.
func roundedConstant(parsed *ast.AST, expression string) error {
	text := []rune(expression)
	for _, e := range ast.MatchDescendants(ast.NavigateAST(parsed), ast.KindMatcher(ast.LiteralKind)) {
		value, ok := e.AsLiteral().(types.Double)
		if !ok {
			continue
		}
		place, ok := parsed.SourceInfo().GetOffsetRange(e.ID())
		if !ok || int(place.Start) >= len(text) {
			continue
		}
		number := written.FindString(string(text[place.Start:]))
		if digitsOf(number) != digitsOf(strconv.FormatFloat(float64(value), 'g', -1, 64)) {
			return fmt.Errorf("%s has more digits than a Float keeps. For a Decimal, write decimal('...')", number)
		}
	}
	return nil
}

// digitsOf gives the digits of a number without zeros at either end.
func digitsOf(number string) string {
	return strings.Trim(between.ReplaceAllString(number, ""), "0")
}
