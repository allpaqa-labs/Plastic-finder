package score

// Average は平均の小数点以下を切り捨てて返す。空なら0。
func Average(scores []int) int {
	if len(scores) == 0 {
		return 0
	}
	return Total(scores) / len(scores)
}

// Highest は最高点を返す。空なら0と false を返す。
func Highest(scores []int) (int, bool) {
	if len(scores) == 0 {
		return 0, false
	}
	best := scores[0]
	for _, s := range scores[1:] {
		best = max(best, s)
	}
	return best, true
}
