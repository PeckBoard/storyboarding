// The ffmpeg filter that puts a part of one picture into another and leaves the
// rest as it was (1.25.16).
//
// It used to go through gbrp and back. That moved every pixel OUTSIDE the boxes
// a little too, always the same way (-0.3 red, +0.3 green, -0.7 blue), and five
// edits added up to a green tint and blotches in a dark suit. Kept in
// yuvj444p, the format of the drawings themselves, the difference outside the
// boxes is 0.00 after five edits (measured on S3-10 of the live run).
//
//  - The image tool's PNG is RGB and is converted ONCE, with full chroma and
//    full range. A JPEG (an older image of the pane) is not converted at all.
//  - The mask is made in gbrp and ONE plane of it is used for all three: a white
//    box drawn in gray or yuv is 235, not 255, and 8% of the old would stay.

/// `edit` is the file the part comes from: how its stream becomes yuvj444p.
export function editToYuv(edit: string): string {
  return /\.jpe?g$/i.test(edit)
    ? "format=yuvj444p,setrange=full"
    : "format=gbrp,scale=flags=accurate_rnd+full_chroma_int+full_chroma_inp:out_color_matrix=bt601:out_range=full,format=yuvj444p,setrange=full";
}

/// From a gbrp mask stream to the merged picture. Before it come the chains
/// that end in [o] (the original) and [e] (the part, as large as the original),
/// and the mask's own chain without a label at its end.
export const MASK_AND_MERGE = "format=gbrp,extractplanes=g,split=3[ma][mb][mc];[ma][mb][mc]mergeplanes=0x001020:yuv444p,setrange=full[m];[o][e][m]maskedmerge[r]";

/// The original's chain.
export const ORIGINAL = "[0:v]format=yuvj444p,setrange=full[o]";

/// The end of the command, up to the file's name.
export const SAVE = '-map "[r]" -frames:v 1 -q:v 2 -pix_fmt yuvj444p';
