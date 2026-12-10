// Breakout: a paddle, a ball and rows of bricks to knock out.
#html
canvas 240, 160
let px = 100
let bx = 120
let by = 120
let vx = 2
let vy = -2
let alive = []
let i = 0
while i < 20 { add true to alive
  i += 1 }
every frame {
  if held("left") { px -= 3 }
  if held("right") { px += 3 }
  px = constrain(px, 0, 200)
  bx += vx
  by += vy
  if bx < 0 or bx > 236 { vx = -vx }
  if by < 0 { vy = -vy }
  if by > 150 and bx > px and bx < px + 40 { vy = -vy }
  if by > 160 { by = 120
    vy = -2 }
  let k = 0
  while k < 20 {
    let col = k % 5
    let row = k / 5
    if alive[k] and bx > col * 48 and bx < col * 48 + 46 and by > row * 12 and by < row * 12 + 10 {
      alive[k] = false
      vy = -vy
    }
    k += 1
  }
  paint "#10131a"
  k = 0
  while k < 20 {
    if alive[k] { box (k % 5) * 48, (k / 5) * 12, 46, 10 color "#6fd0a8" }
    k += 1
  }
  box px, 152, 40, 5 color "#ffd23f"
  circle bx, by, 3 color "#ffffff"
}
