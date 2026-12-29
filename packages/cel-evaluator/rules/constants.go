package rules

import (
	"time"

	"github.com/google/cel-go/common/ast"
	"github.com/google/cel-go/common/types"
	"github.com/google/cel-go/common/types/ref"
)

// wrongConstant finds a call that fails whenever the rule runs, since the text that it
// is given is written in the rule: duration('P2H'), int('x'), getHours('BST'). It makes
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
