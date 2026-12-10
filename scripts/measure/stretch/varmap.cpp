// Signalsmith Stretch with a varying rate, from a time map (#68).
// usage: varmap in.wav out.wav map.txt
// map.txt: lines "outputSample inputSample", increasing, starting at "0 0" and ending at the full
// output length and the input length. Between points the map is linear.
// Build: g++ -std=c++11 -O3 -I <signalsmith-stretch>/include -I <signalsmith-stretch>/cmd varmap.cpp -o varmap
#include <fstream>
#include <iostream>
#include <vector>
#include "signalsmith-stretch/signalsmith-stretch.h"
#include "util/wav.h"

int main(int argc, char *argv[]) {
	if (argc < 4) { std::cerr << "usage: varmap in.wav out.wav map.txt\n"; return 1; }
	Wav in;
	if (!in.read(argv[1]).warn()) return 1;
	std::vector<double> mo, mi;
	std::ifstream mf(argv[3]);
	for (double o, i; mf >> o >> i;) { mo.push_back(o); mi.push_back(i); }
	auto map = [&](double out) {  // output sample -> input sample
		if (out <= mo.front()) return mi.front();
		if (out >= mo.back()) return mi.back() + (out - mo.back());
		size_t k = std::upper_bound(mo.begin(), mo.end(), out) - mo.begin();
		double f = (out - mo[k - 1]) / (mo[k] - mo[k - 1]);
		return mi[k - 1] + f * (mi[k] - mi[k - 1]);
	};
	size_t outLength = size_t(mo.back());
	Wav out;
	out.channels = in.channels;
	out.sampleRate = in.sampleRate;
	out.resize(outLength);

	signalsmith::stretch::SignalsmithStretch<float> stretch;
	stretch.presetDefault(int(in.channels), float(in.sampleRate));
	int seek = stretch.outputSeekLength(1);
	stretch.outputSeek(in, seek);
	size_t block = in.sampleRate / 100, fed = seek, inLength = in.length();
	in.resize(inLength + 4 * in.sampleRate);  // zeros past the end, for the latency
	size_t end = outLength - stretch.intervalSamples();
	for (size_t pos = 0; pos < end;) {
		size_t n = std::min(block, end - pos);
		size_t want = size_t(std::max(0.0, map(double(pos + n + stretch.outputLatency()))) + stretch.inputLatency());
		size_t take = want > fed ? want - fed : 0;
		in.offset = fed;
		out.offset = pos;
		stretch.process(in, int(take), out, int(n));
		fed += take;
		pos += n;
	}
	out.offset = end;
	stretch.flush(out, int(outLength - end));
	out.offset = 0;
	if (!out.write(argv[2]).warn()) return 1;
}
