//go:build wasip1

// The module that the gateway loads. The host writes a message to the memory that
// `input` gives, calls `compile` or `evaluate`, and reads the reply from the memory
// that this returns: its place in the upper 32 bits, its length in the lower.
package main

import (
	"encoding/json"
	"runtime/debug"
	"unsafe"

	"github.com/openfoundry/cel-evaluator/rules"
)

var (
	message  []byte
	reply    []byte
	compiled []*rules.Rule
)

func init() {
	// Below the hard maximum of ../build.mjs, so that Go collects before it is reached.
	debug.SetMemoryLimit(80 << 20)
}

func main() {}

//go:wasmexport input
func input(length int32) int32 {
	if int(length) > cap(message) {
		message = make([]byte, length)
	}
	message = message[:length]
	return int32(uintptr(unsafe.Pointer(unsafe.SliceData(message))))
}

type compileResult struct {
	Paths [][]string  `json:"paths,omitempty"`
	Tree  *rules.Node `json:"tree,omitempty"`
	Error string      `json:"error,omitempty"`
}

//go:wasmexport compile
func compile() int64 {
	var sources []rules.Source
	if err := json.Unmarshal(message, &sources); err != nil {
		return send(answer{Error: err.Error()})
	}
	compiler, err := rules.NewCompiler()
	if err != nil {
		return send(answer{Error: err.Error()})
	}
	compiled = make([]*rules.Rule, len(sources))
	results := make([]compileResult, len(sources))
	for i, source := range sources {
		rule, err := compiler.Compile(source)
		if err != nil {
			results[i].Error = err.Error()
			continue
		}
		compiled[i], results[i].Paths, results[i].Tree = rule, rule.Paths, rule.Tree
	}
	return send(results)
}

type answer struct {
	Value bool   `json:"value"`
	Error string `json:"error,omitempty"`
}

//go:wasmexport evaluate
func evaluate(rule int32) int64 {
	if rule < 0 || int(rule) >= len(compiled) || compiled[rule] == nil {
		return send(answer{Error: "there is no such rule"})
	}
	facts, err := rules.ReadFacts(message)
	if err != nil {
		return send(answer{Error: err.Error()})
	}
	value, err := compiled[rule].Evaluate(facts)
	if err != nil {
		return send(answer{Error: err.Error()})
	}
	return send(answer{Value: value})
}

func send(value any) int64 {
	var err error
	if reply, err = json.Marshal(value); err != nil {
		reply = []byte(`{"error":"the reply could not be written"}`)
	}
	return int64(uintptr(unsafe.Pointer(unsafe.SliceData(reply))))<<32 | int64(len(reply))
}
