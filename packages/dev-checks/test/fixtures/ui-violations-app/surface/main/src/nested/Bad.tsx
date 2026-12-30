export function Bad() {
  return (
    <div>
      <button>raw</button>
      <select />
      <p style="color: red">x</p>
      <p className="bg-[#ff0000]">y</p>
      <p className="text-13 ">z</p>
      <button className="dial">allowed custom widget</button> {/* check:ui-allow — rotary dial, no standard component */}
    </div>
  )
}
