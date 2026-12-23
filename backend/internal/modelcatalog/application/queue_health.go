package application

// GenerationEnqueueFailure is persisted as the public terminal reason. The
// health query counts this reason across workers, never arbitrary Redis errors.
const GenerationEnqueueFailure = "生成队列暂时不可用，请稍后重试"
