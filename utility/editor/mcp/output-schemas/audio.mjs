// Output schemas of the audio tools.

import { any, arr, bool, int, num, obj, result, str } from './schema.mjs';

const CUE = {
  name: str('Name of the cue'),
  start: num('Seconds from the start of the source where it begins'),
  end: num('Seconds from the start of the source where it ends; absent when it plays to the end'),
  loop: bool('Whether it repeats'),
  loopStart: num('Seconds from the start of the cue where the repeated section begins'),
  loopEnd: num('Seconds from the start of the cue where the repeated section ends'),
  volume: num('Volume, 1 as recorded'),
  bus: str('Bus it plays through'),
  concurrency: str('Concurrency group'),
  priority: num('Priority when too many sounds play'),
  markers: arr(obj({ name: str('Name'), time: num('Seconds from the start of the cue') }), 'Named times'),
  length: num('Seconds it plays before repeating; null when the length of the source is not known'),
  problems: arr(str(), 'What is wrong with it; absent when nothing is')
};

export default {
  audio_get_info: result({
    path: str('The file'),
    kind: str('audio or sound_bank'),
    duration: num('Length in seconds; audio files'),
    codec: str('Such as PCM, MP3, Vorbis, Opus or FLAC; null when the header was not understood'),
    sample_rate: int('Samples per second of the file; null when not known'),
    channels: int('Channels of the file'),
    bit_depth: int('Bits per sample of uncompressed and lossless files'),
    bytes: int('Size of the file'),
    peak_db: num('Loudest sample in decibels, 0 the loudest possible'),
    import_settings: any('How builds ship the file: compression (none or opus), quality and channels'),
    compressed_bytes: int('Size of the compressed copy builds ship; null while it is being made'),
    ships_as_source: bool('True when it ships as it is although compression is on, as a copy would be no better'),
    compress_error: str('Why the compressed copy could not be made'),
    sounds: arr(
      obj({ start: num('Seconds'), end: num('Seconds'), peak_db: num('Loudest sample in decibels') }),
      'The parts that are not silent; only with find_sounds'
    ),
    sound_count: int('How many parts were found; more than listed when sounds was cut short'),
    threshold_db: num('Quietest level counted as sound'),
    min_gap: num('Shortest silence in seconds between two sounds'),
    source: str('Audio file the cues are parts of; sound banks'),
    source_exists: bool('Whether the source exists'),
    source_duration: num('Length of the source in seconds'),
    source_error: str('Why the source can not be played'),
    problems: arr(str(), 'What is wrong with the bank as a whole'),
    cues: arr(obj(CUE), 'The cues of a sound bank, with their fields as in the file'),
    cue_count: int('How many cues it has'),
    invalid_cues: int('How many cues have problems'),
    unsaved_changes: bool('Whether the user has changes of the bank in the editor that are not saved'),
    note: str('What to do next')
  }),
  audio_pack_bank: result({
    bank: str('The sound bank made'),
    audio: str('The WAV file made beside it'),
    replaced: arr(str('Path'), 'Files that were there and were replaced'),
    duration: num('Length of the audio file in seconds'),
    sample_rate: int('Samples per second of the audio file'),
    channels: int('Channels of the audio file'),
    cues: arr(
      obj({
        name: str('Name of the cue'),
        source: str('File it was made from'),
        start: num('Seconds'),
        end: num('Seconds')
      }),
      'A cue for each file, in their order'
    ),
    note: str('What to do next')
  }),
  audio_set_compression: result({
    files: arr(
      obj({
        path: str('The audio file'),
        import_settings: any('Its settings now: compression, quality and channels'),
        bytes: int('Size of the file'),
        shipped_bytes: int('Size of what builds ship for it'),
        ships: str('opus for a compressed copy, source for the file itself'),
        error: str('Why no copy could be made; absent when nothing went wrong')
      }),
      'The files, in the order given'
    ),
    bytes: int('Size of all of the files'),
    shipped_bytes: int('Size of what builds ship for all of them'),
    note: str('What it means')
  })
};
