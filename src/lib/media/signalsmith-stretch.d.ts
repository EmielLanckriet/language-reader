declare module 'signalsmith-stretch' {
	export default function SignalsmithStretch(
		context: BaseAudioContext,
		options?: AudioWorkletNodeOptions
	): Promise<AudioWorkletNode>;
}
