package rules

import (
	"strconv"

	"github.com/google/cel-go/common/ast"
	"github.com/google/cel-go/common/types"
)

// Node is a part of a rule, for whoever knows the types to check. Kind says which of
// the fields are set.
type Node struct {
	// name, field, has, call, list, loop, text, whole, float, boolean, null or other
	Kind string `json:"kind"`
	// Of a name, a field (also one that is asked for), a function, a text or a whole number.
	Name string `json:"name,omitempty"`
	// What a field is of, and what a member function is called on.
	Of *Node `json:"of,omitempty"`
	// The arguments or the elements.
	Parts []*Node `json:"parts,omitempty"`
	Loop  *Loop   `json:"loop,omitempty"`
}

// Loop is what a macro such as `all` becomes. It keeps a value, which each step makes anew.
type Loop struct {
	Over  *Node    `json:"over"`
	Names []string `json:"names"`
	Kept  string   `json:"kept"`
	Start *Node    `json:"start"`
	While *Node    `json:"while"`
	Step  *Node    `json:"step"`
	Gives *Node    `json:"gives"`
}

func treeOf(e ast.Expr) *Node {
	switch e.Kind() {
	case ast.IdentKind:
		return &Node{Kind: "name", Name: e.AsIdent()}
	case ast.SelectKind:
		kind := "field"
		if e.AsSelect().IsTestOnly() {
			kind = "has"
		}
		return &Node{Kind: kind, Name: e.AsSelect().FieldName(), Of: treeOf(e.AsSelect().Operand())}
	case ast.CallKind:
		call := e.AsCall()
		node := &Node{Kind: "call", Name: call.FunctionName(), Parts: treesOf(call.Args())}
		if call.IsMemberFunction() {
			node.Of = treeOf(call.Target())
		}
		return node
	case ast.ListKind:
		return &Node{Kind: "list", Parts: treesOf(e.AsList().Elements())}
	case ast.ComprehensionKind:
		c := e.AsComprehension()
		names := []string{c.IterVar()}
		if c.HasIterVar2() {
			names = append(names, c.IterVar2())
		}
		return &Node{Kind: "loop", Loop: &Loop{
			Over: treeOf(c.IterRange()), Names: names, Kept: c.AccuVar(), Start: treeOf(c.AccuInit()),
			While: treeOf(c.LoopCondition()), Step: treeOf(c.LoopStep()), Gives: treeOf(c.Result()),
		}}
	case ast.LiteralKind:
		switch value := e.AsLiteral().(type) {
		case types.String:
			return &Node{Kind: "text", Name: string(value)}
		case types.Int:
			return &Node{Kind: "whole", Name: strconv.FormatInt(int64(value), 10)}
		case types.Double:
			return &Node{Kind: "float"}
		case types.Bool:
			return &Node{Kind: "boolean"}
		case types.Null:
			return &Node{Kind: "null"}
		}
	}
	return &Node{Kind: "other"}
}

func treesOf(list []ast.Expr) []*Node {
	nodes := make([]*Node, len(list))
	for i, e := range list {
		nodes[i] = treeOf(e)
	}
	return nodes
}
