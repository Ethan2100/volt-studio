// Snake: steer with the arrow keys, eat food, grow longer.
#html
canvas 160, 160
let sx = [5]
let sy = [5]
let dx = 1
let dy = 0
let fx = 8
let fy = 8
let t = 0
every frame {
  if held("left") { dx = -1
    dy = 0 }
  if held("right") { dx = 1
    dy = 0 }
  if held("up") { dx = 0
    dy = -1 }
  if held("down") { dx = 0
    dy = 1 }
  t += 1
  if t % 8 == 0 {
    let nx = sx[0] + dx
    let ny = sy[0] + dy
    if nx < 0 or nx > 15 or ny < 0 or ny > 15 { nx = 5
      ny = 5 }
    let i = length(sx) - 1
    while i > 0 {
      sx[i] = sx[i - 1]
      sy[i] = sy[i - 1]
      i -= 1
    }
    sx[0] = nx
    sy[0] = ny
    if nx == fx and ny == fy {
      add nx to sx
      add ny to sy
      fx = random(0, 15)
      fy = random(0, 15)
    }
  }
  paint "#0b1d0b"
  box fx * 10, fy * 10, 10, 10 color "#ff4d6d"
  let k = 0
  while k < length(sx) {
    box sx[k] * 10, sy[k] * 10, 9, 9 color "#7bd88f"
    k += 1
  }
}
