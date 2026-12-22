package auth

import (
	"errors"
	"unicode/utf8"
)

// The CBOR that WebAuthn uses (CTAP2's canonical form): definite lengths,
// no tags, no floats. Anything else is an error. As core/cbor.js.

const cborMaxDepth = 6

var errCBOR = errors.New("auth: invalid CBOR")

// cborMap's keys are int64 or string.
type cborMap map[any]any

// decodeCBOR decodes the one item at offset, and returns where it ends.
func decodeCBOR(b []byte, offset, depth int) (any, int, error) {
	if depth > cborMaxDepth || offset >= len(b) {
		return nil, 0, errCBOR
	}
	first := b[offset]
	offset++
	major, info := first>>5, int(first&31)
	length := info
	if info >= 24 {
		size := map[int]int{24: 1, 25: 2, 26: 4}[info]
		if size == 0 || offset+size > len(b) {
			return nil, 0, errCBOR
		}
		length = 0
		for _, c := range b[offset : offset+size] {
			length = length<<8 | int(c)
		}
		offset += size
	}
	switch major {
	case 0:
		return int64(length), offset, nil
	case 1:
		return -1 - int64(length), offset, nil
	case 2, 3:
		if length > len(b)-offset {
			return nil, 0, errCBOR
		}
		data := b[offset : offset+length]
		if major == 2 {
			return data, offset + length, nil
		}
		if !utf8.Valid(data) {
			return nil, 0, errCBOR
		}
		return string(data), offset + length, nil
	case 4:
		var list []any
		for range length {
			v, end, err := decodeCBOR(b, offset, depth+1)
			if err != nil {
				return nil, 0, err
			}
			list, offset = append(list, v), end
		}
		return list, offset, nil
	case 5:
		m := cborMap{}
		for range length {
			k, end, err := decodeCBOR(b, offset, depth+1)
			if err != nil {
				return nil, 0, err
			}
			switch k.(type) {
			case int64, string:
			default:
				return nil, 0, errCBOR
			}
			if _, twice := m[k]; twice {
				return nil, 0, errCBOR
			}
			if m[k], offset, err = decodeCBOR(b, end, depth+1); err != nil {
				return nil, 0, err
			}
		}
		return m, offset, nil
	case 7:
		switch info {
		case 20:
			return false, offset, nil
		case 21:
			return true, offset, nil
		case 22:
			return nil, offset, nil
		}
	}
	return nil, 0, errCBOR
}
