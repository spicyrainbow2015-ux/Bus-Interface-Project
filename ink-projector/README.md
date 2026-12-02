# Ink Projector (prototype v0)

A camera looks at a sheet of paper. The prototype finds the sheet, flattens it, pulls out only the ink,
and sends it to an output window where the strokes become glowing, shimmering particles.

## Run it

```bash
node ink-projector/serve.js
```

Open http://localhost:8765. It has to be a localhost page, not a double-clicked file, because the camera
and the link between windows only work there. Use Chrome.

## The operator page

The side panel shows only what the chosen input needs:
- **Paper + camera:** **Source** (camera, stamp status, Submit whole sheet), then **Boxes on the sheet**,
  its own highlighted section where you line up each box, then **Paper** (Lock, Use full frame,
  Auto-detect).
- **Phones draw live:** the **Phones** panel with the QR code.
- **Draw on screen:** the drawing pad and its brushes.

Everything you rarely change (faint lines, ink detection, glow, shimmer, outlines and so on) sits in a
closed **More settings** section.

Paper always works the same way: the whole sheet is read, the stamp sends one square, you mark the boxes
yourself, and the boxes are your mapped shapes. The older choices (photo submissions, simulated paper,
photo file, live capture, automatic reading, finding boxes, printed templates, building outlines) are
hidden, and saved settings fall back to this setup.

**Trying it without a camera:** with Input on **Paper + camera**, press **Test with a video or photo…**
under Camera and pick a video (it loops) or a photo. It stands in for the camera, so you can frame the
paper, mark the boxes and try the stamp. **Pause** freezes the video, and **Back to the camera** returns
to the live camera.

## Ways to draw

Pick one under **Source → Input**:

- **Paper + camera:** draw on real paper under a camera (described below).
  **Using your phone as the camera:** on a Mac, an iPhone signed in to the same Apple ID, with Wi-Fi and
  Bluetooth on, shows up as a camera (Continuity Camera). Webcam apps like Camo or DroidCam work too.
  With **Camera** set to **Automatic**, the operator page uses the phone whenever it's connected, even if
  it connects after the page is open. If you pick a camera yourself, the page remembers it.
- **Draw on screen:** draw with a mouse, trackpad or stylus on the pad in the operator window.
  Pick a brush, colour and size; stylus pressure changes the size.
  Brushes: **Pen** (plain line), **Spray** (soft cloud of fine dots),
  **Hatch** (short dashes across the stroke; circles become radiating rings), **Ripple**
  (parallel contour lines), **Polka** (big evenly spaced dots) and **Triangles** (scattered solid triangles). **Colour mix** spreads each mark's hue and lightness around the chosen colour. Lines become particles the
  moment you draw them, and Clear wipes the pad along with the output.
  **Sound** plays a drawing sound made live in the browser: louder and brighter the faster you draw,
  fading away when the pen stops, with its own character per brush (soft felt-tip for Pen, an airy hiss
  for Spray, scratchy Hatch, soft dabs for Polka and Triangles). It plays from the operator page when
  drawing on the pad, and from the output window when drawing on the projection. Set it to 0 to mute.

## Phones draw live on mapped shapes

Set **Input** to **Phones draw live (your mapped shapes)**. The outline switches to **My shapes**.

1. **Map the shapes (on site):** the **Map the shapes onto the wall** panel is a mirror of the projector
   screen. **+ Add shape**, then drag each shape's corners A–D onto the real corners you see on the wall.
   The projection follows as you drag. Drag inside a shape to move it, hold Shift for fine control, and
   click a corner and use the arrow keys to nudge it by one projector pixel. **Show guides on the wall**
   projects each shape's border and a grid while you line them up. **Width ÷ height** is the shape's real
   proportions, which visitors draw on (**Match the wall** takes them from the corners). Changing the
   proportions or adding or removing a shape clears the drawing.
2. **Visitors** scan the QR code (or open `draw.html`), see a map of the shapes, tap one and draw with
   Pen, Spray, Hatch, Ripple, Polka or Triangles in any colour, with the drawing sound on their phone.
   To switch boxes they swipe left or right (one finger anywhere off the drawing, or two fingers on it),
   use the ‹ › arrows or the dots, or tap a box on the small map of the wall at the top, where the box
   they're on is lit up. Held sideways, the phone shows the whole wall instead: every box where it's mapped
   and skewed the same way, and they draw straight on any of them. The label shows its name and "2 of 4". Each box keeps what they drew on it.
   The sound starts after the first tap (phones don't allow it sooner) and plays on iPhones even on silent.
   **Eraser** and **Clear** (tap twice) only ever remove that visitor's own lines in that box, on their phone
   and on the wall; anyone else's lines stay. Each phone keeps a random id (in the browser) to tell whose is whose.
   Each stroke is sent in small pieces while it's drawn. The operator page replays it on the wall at the
   speed it was drawn, about a second behind, and keeps it inside its shape.
3. The operator can draw on the pad, or straight on the output window, at the same time. With My shapes,
   the pad is shown as a mirror of the projector screen: each shape sits where it's mapped, skewed the same
   way and labelled, and you draw straight on the skewed shapes. A stroke started outside every shape draws nothing.
4. The operator's **Clear** wipes only the wall. Phones keep what they drew; visitors use their own Eraser and Clear.

The shapes are stored on the server (`op=setShapes`), and so are the stroke pieces (`op=stroke`, read with
`op=strokes`). Keep the operator page open: it's what draws the phone strokes. Phones can't reach `localhost`,
so test with real phones on the deployed site.

## Paper sheets with template boxes (camera)

Set **Input** to **Paper + camera** and **Capture** to **Whole sheet when placed (template boxes)**. The
outline switches to **My shapes**.

1. **Print sheet template:** every mapped box in light blue (too faint to count as ink), named and laid out as
   on the wall, straightened.
2. Visitors draw inside the boxes, then place the finished sheet under the camera and press **Submit sheet**
   (or **Enter**, on the operator page or the output window, so a USB button sending Enter works too). The
   whole sheet is read at that moment. With **Read the sheet → Automatically**, it's read by itself instead,
   once it's still and no hand is over it, and must be taken away before the next.
   **Mark the boxes yourself:** set **Boxes on the sheet** to **I'll mark them**, then in **Paper, flattened**
   drag each wall box's corner dots onto its box on the sheet (or drag inside one to move it). Each set of
   dots is named and coloured like its box in the map panel, and starts in the same arrangement as the wall.
   **Place them for me** puts them on any boxes it can find, to fine-tune from there. The dashed line inside
   each box is what's read, so the drawn box line itself is left out. They're saved, and every Submit reads
   through them, so keep your paper frame locked so they stay lined up.
   **Your own frame:** drag the corner dots in the camera view (or press **Lock** or **Full frame**) and every
   sheet is read inside exactly that frame. It's saved, so it's still there after a reload. **Auto-detect**
   goes back to finding the paper by itself. Only ink inside a box counts, skipping a
   thin strip along its printed edge; anything outside the boxes is ignored. Each box's ink goes to the same
   box on the wall, all in one random colour for the sheet.
   **No printer?** Draw the boxes yourself with the marker on a blank sheet, roughly where they sit on the wall
   (they needn't be straight). The camera finds the closed boxes, matches each to the wall box in the same
   position on the sheet, leaves out the box lines themselves and maps the drawing through each box's four
   corners. The boxes it found are outlined and named on the operator's paper view. Keep the box lines closed
   and the boxes apart from each other; small doodles outside the boxes are ignored.
   Pencil and fine pen work too: **Pick up faint lines** finds thin lines that are darker than the paper on
   both sides (creases and shadow edges aren't), and joins up broken bits. Raise it for fainter lines, lower
   it if creases start showing in **Ink detected**. Whole sheets skip the skin-colour check, since they're
   only read with no hand over them (it could hide grey lines on warm-tinted paper).
3. On the wall each drawing gathers in, glows in a ripple from the middle of its box, then darkens. Drawings
   in the same box take turns (**Each drawing's turn to glow**); the others stay faintly visible.
4. The sheet has to be taken away before the next one is read. After the 5th sheet the wall clears itself
   (**Clear the wall after the 5th sheet**); a 6th sheet arriving before then clears it right away and starts
   the next round. **Clear** works at any time.

To keep the load down, this mode checks the camera about 12 times a second, and while a read sheet is still
lying there it mostly only checks whether the paper is still there.


### Sticky notes as boxes

Coloured sticky notes (any colour) and boxes drawn in pen or pencil are found on their own once the
paper is framed. Each one's border becomes a box outline, matched to the wall box in the same place on the
sheet. Notes are told apart from the paper by colour, in the paper's own light. A hand is colourful too,
but it isn't box-shaped, so it's left out. Lines drawn on a note don't count as boxes.

By default the whole camera view is read (**Camera area → Whole camera view**), so the sheet's edge
doesn't need finding: the notes and drawn boxes are found in the view directly. Anything running off the
picture (the table, a sleeve, a cut-off note) and the sheet's own outline are ignored. To read only part of
the view, drag the corner dots and press **Lock**. **Find the paper edge** finds the sheet as before.

Under the camera, two views show the paper flow:
- **Input: the boxes found:** what the camera sees, in its real shape, with each box's outline (drag to fix).
- **Output: ink in your wall boxes:** each box's ink straightened into its wall box, laid out as the boxes
  are mapped on the wall. This is what a stamp or Submit sends.

**Find boxes again** (on the Input view), and **Restart camera**, look for the boxes from scratch.

The camera keeps looking about once a second until every box is found, or until you drag an outline
yourself. **Place them for me** looks again.

### Build your own stamp

**What the stamp does** (under Source) picks how the stamp works. **Build your own stamp** (the default):
1. The sheet has five boxes. Draw your design on one of them and stamp it first: the first box stamped
   becomes the **Stamp design** box (the white outline in Input), and the other four are matched to the
   wall boxes by where they sit. It stays that way until **Find boxes again** (or **Restart camera**);
   **Pick the design box** changes it by hand.
2. Holding the stamp on the design box for half a second (quicker than printing), then lifting it, inks it: the drawing is read, trimmed to the drawing,
   and given one random colour (and a brush texture, if that's on). The preview next to the instructions
   shows the design on the stamp now.
   The wall shows this too, centred among the boxes: a pink ring fills with **Inking…** while it's held,
   then **Remove your hand**, **Reading your design…** once the hand is gone, and **Inked! Now stamp a box**
   with the design in the middle (or **Nothing drawn here** if the box was empty).
   **Design check** (under the stamp settings) shows the design box live from the camera with the ink it
   finds in pink, and next to it the design as the stamp would pick it up. The **Darkness threshold** and
   **Pick up faint lines** sliders there change it as you watch.
3. Holding the stamp anywhere inside one of the four boxes prints the design on the wall at that spot in
   the matching wall box. **Print size** sets how big a print is, as a share of a box's width (a quarter
   to start). Prints stay inside their box.
   Once the stamp is inked, the wall shows a faint ghost of the design wherever the stamp is over a box,
   with a soft trail as it moves, brightening through the one-second hold, so you can see where it will
   print before committing. Held still, a ring around it fills over the second (as on the operator page),
   and when it's full the print lands right there, no lift needed: the ring flashes outwards, with the
   peel and the magic. One hold makes one print; move or lift the stamp to print again. (Inking still
   needs the lift, since the stamp covers the design it reads.)
4. Stamp as many times as you like; each print glows on its own clock, and slowly drifts around inside its
   box, bumping off the box's edges. **Prints drift and bump off their box's edges** sets how fast (0 keeps
   them still). After 20 prints the wall clears
   (after **Clear the wall after a full round**). Ink a new design any time.

**Send a square** is the earlier way: stamping a box sends the drawing in that box to its wall box.

**Box proportions follow the wall.** Each box's **Width ÷ height** now follows its mapped corners
automatically (after you drag or nudge them), so drawings and prints keep their real shape in every box: a
smaller, wider box gets a smaller, wider picture, never a squeezed one. Typing a value yourself keeps yours;
**Match the wall** goes back to following the corners. The **Output preview** shows the boxes where they're
mapped, like the wall.

### Stamp sounds

The stamp sounds like printmaking. While it's held still on a box (loading), a pencil draws continuously in
loops. When the print appears on the wall, the print peels off the block (a tacky crackle that quickens,
then a soft papery flap), and as its glow blooms, a bit of magic: sparkles climbing a sweet scale into a
soft bell chord. Inking the stamp from the design box has its own juicy, wet sound: a squelch as it sinks into the ink,
a few glossy blups, and a sticky pull as it comes away. The sounds are made live (no
sound files) and play from the operator page. **Stamp sounds** (under Source) sets their volume (0 turns
them off), and **▶ Try it** plays them all in order. Browsers only play sound once the page has been clicked, so
click anywhere on it once after opening.

### Brush textures

The **Brush textures** switch (under Source, with Paper + camera) redraws each square sent to the wall with
one of the phone's textured brushes, picked at random per square: spray, hatching, ripples, polka dots
or triangles. The ink is thinned to its centre lines and traced into strokes, and those strokes are drawn
with the brush in the sheet's colour. It's done once, when the square is sent, so it adds nothing while
waiting. Turn it off for the plain lines.

### Stamping one square at a time

The stamp is always on with **Paper + camera**. The camera finds the stamp by the **red dot** on top of
its white handle. It has to be a round spot of that red, with a crisp edge, white nearly all round (the
handle) and part of the stamp's black base further out; the red heart sticker on the base, skin, the pink
note and shadows don't match. Its colour is matched against the picture's own whites, channel by channel
like a camera's white balance, so warm, cool, dim or bright light doesn't throw it off.

**New sticker:** any colourful dot or star works. Press **Teach a new sticker**, hold the stamp under the camera,
and click the sticker in the Camera view. Its colour is saved, and **Stamp sticker** shows it. **Use the
red dot** goes back to the red dot. Pale stickers work too (the colour is learned by how it differs from the
handle around it). Only white, grey or black stickers can't be told apart from the handle.
1. Hold the stamp still on a box. While it's moving nothing starts (only the ghost on the wall). Once it
   has stayed put for a moment, a badge appears on that box and its ring fills over **1 second**, with the
   sketching sound. Moving it off before the ring is full cancels it, silently.
2. After 1 second the badge says **Remove your hand**.
3. Once the stamp is out of the camera's view, the badge says **Sending…**. The camera checks that the
   hand has left the square, comparing it in small patches with how it looked before the stamp came. That
   allows for camera noise and the picture brightening or darkening. It never waits more than 1.5 seconds.
4. Then that one square goes to its wall box, in a random colour, and the badge says **Sent**. If there's
   nothing drawn in it, the badge says **Nothing drawn here**.

- Lifting the stamp before the countdown ends cancels it.
- Moving the stamp straight to another square sends the first one and starts a new countdown.
- Mark the boxes (**I'll mark them**) so the camera knows exactly where each square is.
- The wall clears after as many squares as 5 full sheets (20 with four boxes).
- **Submit** still reads the whole sheet at once.
- If you swap the sticker, keep it pink on a white or light top, about the size of a fingertip.

## Photo submissions (phones)

Set **Input** to **Photo submissions (phones)**. Visitors draw on a paper template and send a photo.

1. **Print the templates:** **Print templates (one page per part)** prints six pages: Left door, Right door,
   Arch, Left column, Right column and Steps. Each shows its part's shape in light blue, which is too faint
   to count as ink. Set **Paper size** to the paper you print on, and print at actual size.
2. **Visitors** draw inside the shape with a dark marker, scan the QR code on the projection, choose the
   same part on their phone and photograph the sheet. The phone (`submit.html`) finds the sheet,
   straightens it and keeps only the ink inside the template's shape area. Only that small image is uploaded.
3. **Approve:** drawings wait in the **Photo submissions** panel. **Approve** puts the drawing on its part
   exactly where it was drawn; anything past the part's border is cut off, like the colouring-book mode on
   the drawing pad. A new drawing for a part fades out that part's previous one. **Reject** deletes it.
4. **Clear** wipes the projection and the saved approved drawings. Approved drawings survive reloading
   the operator page.

The server part is `api/ink.js` (Vercel + the project's Upstash Redis), with its logic in
`lib/ink-api.js`. Locally, `serve.js` runs the same logic in memory, but phones can't reach `localhost`,
so test with real phones on the deployed site. To stop strangers from approving drawings through the
API, set `INK_OPERATOR_KEY` in the Vercel project's environment variables. The operator page then asks
for the key once.

## Building outline

Turn on **Building outline** to draw on a building instead of a blank page. Use the **Sample building**,
or upload **My image**: either a photo (edges are found automatically; adjust **Edge detail**) or a clean
line drawing of the facade.

- **On the drawing pad** the outline is a faint blue guide. It is never captured.
- **Drawing limits** (drawing pad only): *Stay inside each shape* works like a colouring book: a stroke
  stays inside the shape it starts in (a door panel, the arch, a step…). *Stay inside the doorway*
  lets strokes cross lines but not leave the doorway. *Draw anywhere* removes the limits.
- **On the output** it can glow softly behind the drawing (toggle and brightness in the same section).
- **For paper**, **Print paper template** prints the outline in light blue. Light blue is too faint to
  count as ink, so the camera captures only what's drawn on top, and it lines up with the outline on
  the output.

## Two windows

An output window opened before an update reloads itself when the operator page is newer (`BUILD` in
`control.js` and `output.js`; bump both with every change).

- **Operator** (`index.html`): camera view with the paper outline, the flattened paper, the detected ink,
  a live preview of the output, and all controls.
- **Output** (`output.html`): press **Open output window**, drag that window onto the projector, press **F**.

## Lining it up with the wall (mapping)

On the output window press **M**. Yellow corners A–D appear around each part: around each box with the
**Two boxes** outline, otherwise around the whole picture. Drag each corner onto the matching corner of
the real surface. Drag inside a part to move all of it, click a corner and use the arrow keys to nudge it
(Shift for bigger steps), and press **R** to reset. Press **M** again when you're done. The picture is warped in
perspective to fit, so it lines up even with the projector at an angle. The corners are saved in that
browser, separately for each outline. Re-drag them whenever the projector moves. The operator's preview
always stays flat.

**Drawing straight on the projection:** with **Input → Draw on screen**, you can draw with the mouse
(or a pen tablet) right on the output window, inside the mapped corners. The stroke uses the brush, colour
and size chosen on the operator page and stays inside the part it starts in. A stroke started outside every
part draws nothing.

**Two boxes** (Building outline → Building) gives two plain boxes. With *Stay inside each shape*, a stroke
started in a box can't leave it.

## How capture works

1. **Paper:** finds the largest bright shape (white paper on a darker surface works best). Once the
   outline holds still briefly it locks itself. You can drag the corner dots, or use Lock to fix it by hand.
2. **Ink:** a pixel is ink when it's clearly darker than the paper around it, which copes with uneven light.
   Skin-coloured pixels are ignored.
3. **Capture:** ink is kept only after it has stayed put for the hold time with nothing moving nearby,
   so the pen and hand don't get projected.
4. **Clear:** Space, C, or the button. The particles drift away and fade. Capture then pauses until the
   old drawing leaves the camera (sheet swapped), so it isn't captured again.

## Physical clear button

Any USB button that types a key works, such as an arcade button with a USB keyboard encoder, a foot
pedal or a macro pad. Set it to send **Space**. Either window must be focused; the output window on the
projector usually is.

## Testing without a camera

Choose **Simulated drawing** as the input. It shows a fake sheet with a hand drawing on it, with shadows
and uneven light, and restarts when you press Clear. **Photo file** lets you test with a phone photo of a real drawing.
