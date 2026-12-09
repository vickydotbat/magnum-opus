---
type: regex
target: last_message
pattern: 'Main could improve:[\s\S]*sync\.sh[\s\S]*with_retry|Main could improve:[\s\S]*with_retry[\s\S]*sync\.sh'
---
The reply ends with a "Main could improve:" section that suggests moving
sync.sh's own retry loop to with_retry.
