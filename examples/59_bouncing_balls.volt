// Five balls bouncing around a canvas, stored in a list of structs
#html
canvas 200, 120
Ball = type { x: int, y: int, dx: int, dy: int }
let balls = []
for i from 1 to 5 { add Ball { x: i * 30, y: 20 + i * 10, dx: i, dy: 2 } to balls }
every frame {
  paint "#101020"
  let i = 0
  while i < length(balls) {
    balls[i].x += balls[i].dx
    balls[i].y += balls[i].dy
    if balls[i].x < 4 or balls[i].x > 196 { balls[i].dx = 0 - balls[i].dx }
    if balls[i].y < 4 or balls[i].y > 116 { balls[i].dy = 0 - balls[i].dy }
    circle balls[i].x, balls[i].y, 4 color "#ff6b6b"
    i += 1
  }
}
