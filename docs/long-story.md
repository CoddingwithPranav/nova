# Ten-minute stories

A ten-minute animated short, 16:9, written, checked, approved by you, and only
then rendered. Template: **`story-longform-to-phone`**.
- **Contract:** `packages/shared/src/story.ts`.
- **Writer:** `story.bible` (`tools/research/src/story.ts`).
- **Renderer:** `apiwrapper.story-render` (`tools/gateway/src/story.ts`).

## Writing it

`story.bible` asks Antigravity in two passes.

1. **The outline.** It is a blockbuster in miniature:
   - a striking opening and the inciting incident inside the first minute;
   - rising obstacles, each caused by the last;
   - a midpoint turn and an all-is-lost beat;
   - a climax won by something set up earlier, and an ending that echoes the opening.

   At most four characters, each with a **fixed look** pasted into every shot,
   and at most four places. A second call reads the outline **as a story
   editor** and rewrites it once when it fails: an unclear want, a random
   event, no midpoint, a climax that pays off nothing.
2. **The shots,** sequence by sequence, against the fixed outline. A
   sixty-shot film asked for in one reply loses both the thread and the JSON.

`storyProblems` refuses what a viewer would notice:
- a line spoken by someone who is not on screen, or **more than one speaker in a shot** (the measured lip-sync rule);
- a line too long to say in one 10-second shot;
- a character or place that was never introduced;
- a shot that jumps back to an earlier sequence.

The climax's first shots are re-cut as the **cold open**. Earlier episodes are
remembered (`ctx.memory`, `story:<series>`) so the next film is a new story.

## Your approval comes first

The story lands on the phone's **Stories** tab (and the dashboard's Approvals → Stories) with its outline. Nothing is
drawn or rendered unless you approve it: the edges after the approval carry
`when: ['APPROVED']`.

## Rendering it

The cast is drawn once as a sheet (`apiwrapper.character`). The renderer then
does two things:
- **Plates:** it draws a plate of each place with Gemini (kept).
- **Shots:** it renders every shot through Flow's **Ingredients**, with the
  cast sheet and the shot's plate as references. Faces and places are held
  by pictures, not words.

Each shot's gateway job, and then its clip, is saved to the checkpoint as soon
as it exists. A restart, a deploy or a retry resumes the film, and a finished
shot is never paid for twice. A shot that fails is retried on the next attempt;
the others carry on.

## Putting it together

- **The cut:** the cold open and then every shot, tightly cut.
- **The sound:**
  - four Gemini score tracks, crossfaded;
  - the score laid under the dialogue at about −15 dB;
  - mastered to −14 LUFS;
  - the subtitles (one line per shot) burned in.
- **The post:** a thumbnail designed by ChatGPT from the cold open's frame
  (`apiwrapper.thumbnail`), cropped to 1280×720, and chapters from the sequences.

## Capacity

A film is sixty Omni clips of 10 s. Nova's budget is four clips per
account a day, so the fifteen daily Shorts already use most of it.

Run long stories **weekly**, and only once there are more accounts. With
twenty-six accounts the roster makes about a hundred clips a day.
