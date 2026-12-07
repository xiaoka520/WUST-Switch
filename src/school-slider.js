import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { HttpError } from './protocol.js';
import { ajax, encryptCAS, fetchSchool, postForm, readJSON, school } from './school-http.js';

function grayscale({data, width, height}) {
  const values = new Float64Array(width * height);
  for (let index = 0; index < values.length; index++) {
    const offset = index * 4;
    values[index] = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
  }
  return values;
}

function decodeImages(challenge) {
  if (typeof challenge?.smallImage !== 'string' || typeof challenge.bigImage !== 'string' ||
      challenge.smallImage.length > 6_000_000 || challenge.bigImage.length > 6_000_000) return null;
  const source = Buffer.from(challenge.smallImage, 'base64');
  const secret = source.subarray(-16).toString('ascii');
  if (source.length < 40 || !/^[!-~]{16}$/.test(secret)) return null;
  const picture = Buffer.from(challenge.bigImage, 'base64');
  const readPNG = data => {
    if (data.length < 24 || data.readUInt32BE(16) > 2048 || data.readUInt32BE(20) > 2048) return null;
    return PNG.sync.read(data);
  };
  try {
    const piece = readPNG(source.subarray(0, -16));
    const background = picture[0] === 0xff && picture[1] === 0xd8
      ? jpeg.decode(picture, {useTArray: true, maxResolutionInMP: 4, maxMemoryUsageInMB: 48})
      : readPNG(picture);
    return piece && background ? {piece, background, secret} : null;
  } catch { return null; }
}

// Same normalized correlation and ambiguity thresholds as WF's SliderCaptchaSolver.
export function matchSlider(challenge) {
  const images = decodeImages(challenge);
  if (!images) return null;
  const {background, piece, secret} = images;
  const {width, height} = background;
  if (challenge.tagWidth !== piece.width || piece.width >= width ||
      !Number.isInteger(challenge.yHeight) || challenge.yHeight < 0) return null;
  const fullHeight = Math.abs(piece.height - height) <= 2;
  const yOrigin = fullHeight ? 0 : challenge.yHeight;
  const rows = fullHeight ? height : piece.height;
  if (yOrigin + rows > height) return null;
  const alpha = (x, y) => piece.data[(Math.min(piece.height - 1, Math.floor(y * piece.height / rows)) * piece.width + x) * 4 + 3];
  const gray = grayscale(piece);
  const source = grayscale(background);
  const indices = [];
  const samples = [];
  let sum = 0;
  for (let y = 2; y < rows - 2; y += 2) {
    for (let x = 2; x < piece.width - 2; x += 2) {
      if (alpha(x, y) < 250 || alpha(x - 2, y) < 250 || alpha(x + 2, y) < 250 ||
          alpha(x, y - 2) < 250 || alpha(x, y + 2) < 250) continue;
      const pixel = gray[Math.floor(y * piece.height / rows) * piece.width + x];
      sum += pixel;
      samples.push(pixel);
      indices.push((y + yOrigin) * width + x);
    }
  }
  const count = samples.length;
  if (count < 32) return null;
  const mean = sum / count;
  let variance = 0;
  for (let i = 0; i < count; i++) {
    samples[i] -= mean;
    variance += samples[i] * samples[i];
  }
  if (variance <= count) return null;
  const scores = [];
  let best = -1;
  for (let x = 0; x <= width - piece.width; x++) {
    let total = 0;
    let squares = 0;
    let covariance = 0;
    for (let i = 0; i < count; i++) {
      const value = source[indices[i] + x];
      total += value;
      squares += value * value;
      covariance += value * samples[i];
    }
    const spread = squares - total * total / count;
    scores.push(spread > count ? covariance / Math.sqrt(variance * spread) : -1);
    if (best < 0 || scores[x] > scores[best]) best = x;
  }
  const second = Math.max(-1, ...scores.filter((_, x) => Math.abs(x - best) > Math.max(8, piece.width / 4)));
  const canvasLength = 280;
  const moveLength = best * canvasLength / width;
  if (scores[best] < 0.65 || scores[best] - second < 0.03 || moveLength <= 0 || moveLength > 240) return null;
  return {canvasLength, moveLength, secret};
}

function movement(canvasLength, moveLength) {
  const duration = 1400;
  const tracks = [{a: 0, b: 0, c: 0}];
  const drift = randomInt(20, 41) * (randomInt(2) ? 1 : -1) * Math.min(1, moveLength / 160);
  let elapsed = 0;
  while (elapsed < duration) {
    const interval = Math.min(duration - elapsed, randomInt(15, 25));
    elapsed += interval;
    const ratio = elapsed / duration;
    const progress = ratio * ratio * (3 - 2 * ratio);
    const jitter = Math.sin(ratio * Math.PI) * Math.sin(ratio * 25) * 0.85;
    tracks.push({a: elapsed === duration ? moveLength : moveLength * progress + jitter, b: drift * progress + jitter, c: interval});
  }
  return {canvasLength, moveLength, tracks};
}

export async function verifySchoolSlider(jar, url, signal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let matched;
    for (let refresh = 0; refresh < 10 && !matched; refresh++) {
      signal?.throwIfAborted();
      const response = await fetchSchool(jar, school + '/authserver/common/openSliderCaptcha.htl', {headers: ajax(url), signal});
      matched = matchSlider(await readJSON(response));
    }
    if (!matched) throw new HttpError(502, '学校滑块暂时无法可靠匹配，请稍后登录');
    const track = movement(matched.canvasLength, matched.moveLength);
    await delay(1400, undefined, {signal});
    const response = await postForm(jar, school + '/authserver/common/verifySliderCaptcha.htl',
      {sign: encryptCAS(JSON.stringify(track), matched.secret)}, {referer: url, xhr: true, signal});
    if (String((await readJSON(response)).errorCode) === '1') return;
  }
  throw new HttpError(400, '学校未通过滑块校验，请重试登录');
}
