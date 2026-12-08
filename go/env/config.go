package env

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/tylixjs/tylix/go/ordered"
)

// ConfigFile is where `tylix dev` and `tylix build` write the resolved
// tylix.config, relative to the app folder.
const ConfigFile = ".tylix/config.json"

// Config is a resolved tylix.config. The config file is JavaScript, so a
// binary can't read it; the CLI resolves it into .tylix/config.json:
//
//	{
//	  "version": 1,
//	  "env": { "APP_NAME": "Shop", "PORT": "8080", "CSP_MODE": "enforce" },
//	  "config": { "auth": { "tokenExpiresInSeconds": 600 } }
//	}
//
// Env holds the settings the file sets, under the variable that overrides
// each one (Env.WithConfig layers them as Node does). Tree holds values no
// variable sets. Secrets are never written there: they come from the
// environment only.
type Config struct {
	Env  [][2]string
	Tree *ordered.Object
}

// ParseConfig parses .tylix/config.json.
func ParseConfig(data []byte) (*Config, error) {
	doc, err := ordered.DecodeObject(data)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", ConfigFile, err)
	}
	version, _ := doc.Get("version")
	if n, ok := ordered.Number(version); !ok || n != 1 {
		return nil, fmt.Errorf("%s is format version %v; this binary reads 1. Run `tylix build` again", ConfigFile, version)
	}
	config := &Config{Tree: &ordered.Object{}}
	if vars, ok := get[*ordered.Object](doc, "env"); ok {
		for _, f := range vars.Fields() {
			switch v := f.Value.(type) {
			case string:
				config.Env = append(config.Env, [2]string{f.Key, v})
			case bool:
				config.Env = append(config.Env, [2]string{f.Key, fmt.Sprint(v)})
			default:
				if n, ok := ordered.Number(v); ok {
					config.Env = append(config.Env, [2]string{f.Key, ordered.FormatNumber(n)})
				}
			}
		}
	}
	if tree, ok := get[*ordered.Object](doc, "config"); ok {
		config.Tree = tree
	}
	return config, nil
}

// LoadConfig reads <dir>/.tylix/config.json: nil, nil when there is none.
func LoadConfig(dir string) (*Config, error) {
	data, err := os.ReadFile(filepath.Join(dir, ConfigFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%s: %w", ConfigFile, err)
	}
	return ParseConfig(data)
}

// Get is a value by dotted path ("auth.tokenExpiresInSeconds"); null
// counts as missing.
func (c *Config) Get(path string) (any, bool) {
	var current any = c.Tree
	for _, part := range strings.Split(path, ".") {
		obj, ok := current.(*ordered.Object)
		if !ok {
			return nil, false
		}
		if current, ok = obj.Get(part); !ok {
			return nil, false
		}
	}
	return current, current != nil
}

func get[T any](o *ordered.Object, key string) (T, bool) {
	v, _ := o.Get(key)
	t, ok := v.(T)
	return t, ok
}
