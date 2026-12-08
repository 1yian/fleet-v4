use strict;
use warnings;
use POSIX qw(setsid setpgid);
use Fcntl qw(:flock);
use Time::HiRes qw(time alarm clock_gettime CLOCK_MONOTONIC);

my ($slots, $seconds, $script) = @ARGV;
open my $job, '>>', 'lock' or die $!;
unless (flock($job, LOCK_EX | LOCK_NB)) {
    print 'running';
    exit;
}
if (-f 'result') {
    open my $result, '<', 'result' or die $!;
    print <$result>;
    exit;
}

my $slot;
for (1..$slots) {
    open $slot, '>>', "../slot-$_" or die $!;
    last if flock($slot, LOCK_EX | LOCK_NB);
    undef $slot;
}
unless ($slot) {
    print 'queued';
    exit;
}

my $monitor = fork();
defined $monitor or die $!;
if ($monitor) {
    print 'running';
    exit;
}
setsid();
open STDIN, '<', '/dev/null' or die $!;
open STDOUT, '>', 'log' or die $!;
open STDERR, '>&', STDOUT or die $!;

my $started_at = int(time() * 1000);
my $start = clock_gettime(CLOCK_MONOTONIC);
my $pid = fork();
defined $pid or die $!;
unless ($pid) {
    setpgid(0, 0);
    exec '/bin/sh', '-ec', $script;
    exit 127;
}
setpgid($pid, $pid);
my $expired = 0;
$SIG{ALRM} = sub { $expired = 1; kill 9, -$pid };
alarm $seconds;
waitpid $pid, 0;
my $code = $expired ? 124 : ($? & 127) ? 128 + ($? & 127) : $? >> 8;
alarm 0;
kill 9, -$pid;
print STDERR "Host check timed out\n" if $expired;
my $duration = int((clock_gettime(CLOCK_MONOTONIC) - $start) * 1000);
open my $result, '>', 'result.tmp' or die $!;
print $result join(' ', $code, $started_at, $duration);
close $result or die $!;
rename 'result.tmp', 'result' or die $!;
