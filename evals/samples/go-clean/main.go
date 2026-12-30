package main

import (
	"fmt"

	"gradebook/report"
	"gradebook/score"
)

func main() {
	students := []report.Student{
		{Name: "佐藤", Score: 72},
		{Name: "鈴木", Score: 91},
	}
	for _, line := range report.Lines(students) {
		fmt.Println(line)
	}

	scores := score.WithBonus([]int{72, 91}, 5)
	best, ok := score.Highest(scores)
	fmt.Println(score.Average(scores), best, ok)
}
