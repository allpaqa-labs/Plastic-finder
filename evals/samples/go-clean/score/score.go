// Package score は点数の一覧を扱う。
package score

import "slices"

// WithBonus は、点数の末尾に加点を足した新しいスライスを返す。
// scores は変更しない。
func WithBonus(scores []int, bonus int) []int {
	return append(slices.Clip(scores), bonus)
}

// Total は点数の合計を返す。
func Total(scores []int) int {
	sum := 0
	for _, s := range scores {
		sum += s
	}
	return sum
}
