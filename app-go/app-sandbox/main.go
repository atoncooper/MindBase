// Command app-sandbox runs the code-execution control plane.
package main

import (
	"app-sandbox/internal/app"
	_ "embed"
)

//go:embed default.yaml
var defaultYAML []byte

func main() { app.Run(defaultYAML) }
