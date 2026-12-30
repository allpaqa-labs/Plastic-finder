// Package report は成績の一覧を作る。
package report

import (
	"cmp"
	"fmt"
	"slices"
)

// Student は1人分の点数。
type Student struct {
	Name  string
	Score int
}

// Lines は点数の高い順に1人1行を返す。同じ点数の人は渡した順のまま。
func Lines(students []Student) []string {
	sorted := slices.Clone(students)
	slices.SortStableFunc(sorted, func(a, b Student) int {
		return cmp.Compare(b.Score, a.Score)
	})
	lines := make([]string, 0, len(sorted))
	for _, s := range sorted {
		lines = append(lines, fmt.Sprintf("%s: %d (%s)", s.Name, s.Score, grade(s.Score)))
	}
	return lines
}

func grade(points int) string {
	switch {
	case points >= 80:
		return "A"
	case points >= 60:
		return "B"
	default:
		return "C"
	}
}
