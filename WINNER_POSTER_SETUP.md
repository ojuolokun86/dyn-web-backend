# Winner Poster

The admin winner poster is composed in the browser after an event is marked
`winner_announced`. It uses the event's recorded winner, their original
contender photo, the community logo, and the winner's trophy records for that
event. The poster contains no other contenders or point breakdown.

No AI image editing or external image-generation service is used. The winner's
original photo is kept intact; the poster adds the branded layout around it.
The admin can preview and download the poster or download the original
contender photo. The separate season poster continues to include all event
contenders.

Both winner data and original-photo download endpoints require admin
authentication. The original photo is fetched server-side from this project's
Supabase Storage, validated as PNG, JPEG, or WebP, and returned as a download.
